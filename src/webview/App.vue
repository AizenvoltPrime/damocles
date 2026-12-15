<script setup lang="ts">
import { ref, computed, defineAsyncComponent, nextTick, provide, watch } from "vue";
import { useI18n } from "vue-i18n";
import { toast } from "vue-sonner";
import { initLocaleMessaging } from "@/i18n";
import { onKeyStroke, useResizeObserver } from "@vueuse/core";
import { storeToRefs } from "pinia";
import VirtualizedMessageList from "./components/VirtualizedMessageList.vue";
import JumpToLatestButton from "./components/JumpToLatestButton.vue";
import ChatInput from "./components/ChatInput.vue";
import ComposerStatusStrip from "./components/composer/ComposerStatusStrip.vue";
import WorktreeComposerStatus from "./components/composer/WorktreeComposerStatus.vue";
import WorktreePendingChip from "./components/composer/WorktreePendingChip.vue";
import WorktreeDeletedCard from "./components/composer/WorktreeDeletedCard.vue";
import MirroredChatCard from "./components/composer/MirroredChatCard.vue";
import HeldMessageChips from "./components/composer/HeldMessageChips.vue";
import ConnectionBanner from "./components/ConnectionBanner.vue";
import DesignHeader from "./components/design/DesignHeader.vue";
import DesignSupersededCard from "./components/design/DesignSupersededCard.vue";
import DesignVersionPrompt from "./components/design/DesignVersionPrompt.vue";
import DesignApprovalPrompt from "./components/design/DesignApprovalPrompt.vue";
import { useDesignStore } from "./stores/useDesignStore";
import { useThemePromptStore } from "./stores/useThemePromptStore";
import { provideSendPrompt } from "./composables/useSendPrompt";
import { useConnectionStore } from "./stores/useConnectionStore";
import { chatOffline, useChatHost } from "./composables/useChatHost";
import { useLocalizedText } from "./composables/useLocalizedText";
import { useMcpPanelWrites } from "./composables/useMcpPanelWrites";
import { CloudOff, LoaderCircle, Users } from "lucide-vue-next";
import { branchLeaf } from "@/utils/branch-leaf";
import { windDownText } from "@/utils/windDownText";
import { runningToolName } from "@/lib/running-tool";
import ChatHeader from "./components/chat-header/ChatHeader.vue";
import SessionHistoryDropdown from "./components/chat-header/SessionHistoryDropdown.vue";
import type { HeaderAction } from "./components/chat-header/headerActions";
import EmptyState from "./components/EmptyState.vue";
import PlanReadyBanner from "./components/PlanReadyBanner.vue";
import ExtensionUiDialog from "./components/ExtensionUiDialog.vue";
import { PANEL_HOST_SETTINGS } from "./components/settings/panel-host-settings";
import { useToolSwitchWrites } from "./components/settings/tool-groups";
import { Toaster } from "@/components/ui/sonner";
import McpStatusPanel from "./components/McpStatusPanel.vue";
import ToolsStatusPanel from "./components/ToolsStatusPanel.vue";
import StatusBar from "./components/StatusBar.vue";
import BudgetWarning from "./components/BudgetWarning.vue";
import ContextWarningBanner from "./components/ContextWarningBanner.vue";
import AuthFailureBanner from "./components/AuthFailureBanner.vue";
import ForgeRefusedNotice from "./components/ForgeRefusedNotice.vue";
import AllowanceUnavailableBanner from "./components/AllowanceUnavailableBanner.vue";
import McpRenamedRulesBanner from "./components/McpRenamedRulesBanner.vue";
import RewindConfirmModal from "./components/RewindConfirmModal.vue";
import PermissionPrompt from "./components/PermissionPrompt.vue";
import ElicitationPrompt from "./components/ElicitationPrompt.vue";
import SignInPrompt from "./components/SignInPrompt.vue";
import { useJarvisLifecycle } from "./composables/useJarvisLifecycle";
import { provideMessageListRef } from "./composables/useMessageListRef";
import { providePageHeading } from "./composables/usePageHeading";

useJarvisLifecycle();

const VoiceFirstRunModal = defineAsyncComponent(() => import("./components/VoiceFirstRunModal.vue"));
const VoiceModelDownloadModal = defineAsyncComponent(() => import("./components/VoiceModelDownloadModal.vue"));
const VoiceModelUpgradeModal = defineAsyncComponent(() => import("./components/VoiceModelUpgradeModal.vue"));

const SubagentOverlay = defineAsyncComponent(() => import("./components/SubagentOverlay.vue"));
const DiffOverlay = defineAsyncComponent(() => import("./components/DiffOverlay.vue"));
const McpToolOverlay = defineAsyncComponent(() => import("./components/McpToolOverlay.vue"));
const McpResourcePicker = defineAsyncComponent(() => import("./components/McpResourcePicker.vue"));
const ToolOverlay = defineAsyncComponent(() => import("./components/ToolOverlay.vue"));
const RewindBrowser = defineAsyncComponent(() => import("./components/RewindBrowser.vue"));
const CompactionRewindConfirm = defineAsyncComponent(() => import("./components/CompactionRewindConfirm.vue"));
const QuestionPrompt = defineAsyncComponent(() => import("./components/QuestionPrompt.vue"));
const FormPrompt = defineAsyncComponent(() => import("./components/FormPrompt.vue"));
const SettingsModal = defineAsyncComponent(() => import("./components/settings/SettingsModal.vue"));
const PlanApprovalOverlay = defineAsyncComponent(() => import("./components/PlanApprovalOverlay.vue"));
const PlanViewOverlay = defineAsyncComponent(() => import("./components/PlanViewOverlay.vue"));
const BindPlanOverlay = defineAsyncComponent(() => import("./components/BindPlanOverlay.vue"));
const ContextInjectionOverlay = defineAsyncComponent(() => import("./components/context-injection/ContextInjectionOverlay.vue"));
const ContextUsageOverlay = defineAsyncComponent(() => import("./components/ContextUsageOverlay.vue"));
const SubscriptionUsageOverlay = defineAsyncComponent(() => import("./components/SubscriptionUsageOverlay.vue"));
const UsageStatsOverlay = defineAsyncComponent(() => import("./components/usage-stats/UsageStatsOverlay.vue"));
const SkillApprovalPrompt = defineAsyncComponent(() => import("./components/SkillApprovalPrompt.vue"));
// Desktop only: rendered while core holds a theme prompt, which VS Code never raises, so its webview never fetches them.
const ThemeChangePrompt = defineAsyncComponent(() => import("./components/theme/ThemeChangePrompt.vue"));
const ThemeScreenshotPrompt = defineAsyncComponent(() => import("./components/theme/ThemeScreenshotPrompt.vue"));
const ThemeInstallPrompt = defineAsyncComponent(() => import("./components/theme/ThemeInstallPrompt.vue"));
const ThemeScreenshotGrantStrip = defineAsyncComponent(() => import("./components/theme/ThemeScreenshotGrantStrip.vue"));
const MemoryPanel = defineAsyncComponent(() => import("./components/MemoryPanel.vue"));
const MemoryAuditOverlay = defineAsyncComponent(() => import("./components/memory-audit/MemoryAuditOverlay.vue"));
const ConsolidationOverlay = defineAsyncComponent(() => import("./components/ConsolidationOverlay.vue"));
const BackgroundTasksOverlay = defineAsyncComponent(() => import("./components/BackgroundTasksOverlay.vue"));
const TeamOverlay = defineAsyncComponent(() => import("./components/TeamOverlay.vue"));
const TeamAgentOverlay = defineAsyncComponent(() => import("./components/TeamAgentOverlay.vue"));
const CompassGraphOverlay = defineAsyncComponent(() => import("./components/CompassGraph.vue"));
const CompassSearchOverlay = defineAsyncComponent(() => import("./components/CompassSearchPanel.vue"));
const CompassValidationOverlay = defineAsyncComponent(() => import("./components/CompassValidationPanel.vue"));
const BtwAsideBubble = defineAsyncComponent(() => import("./components/BtwAsideBubble.vue"));
// The only path to Monaco: rendered solely while hostCapabilities.monaco is on, so the VS Code webview never fetches the chunk.
const EditorOverlayHost = defineAsyncComponent({
  loader: () => import("./components/editor/EditorOverlayHost.vue"),
  // Closing what asked for the editor unmounts the failed host, so the next request loads the chunk again.
  onError: (error, _retry, fail) => {
    toast.error(t("editor.loadFailed", { error: error.message }));
    fail();
    editorStore.dismissView();
  },
});
import PromptNavigator from "./components/PromptNavigator.vue";
import { openSettings, useOpenSettings } from "@/composables/useOpenSettings";
import { usePlatformBridge } from "./composables/usePlatformBridge";
import { remPx } from "./composables/useRemPx";
import { useBtwAsk } from "./composables/useBtwAsk";
import { useMessageHandler } from "./composables/message-handler";
import { useDoubleKeyStroke } from "./composables/useDoubleKeyStroke";
import { useStickToBottom } from "./composables/useStickToBottom";
import { useExpandedTool } from "./composables/useExpandedTool";
import { hasOpenOverlay, reportModalLayers } from "./composables/useOverlayEscape";
import { useUserScopeMemory, type MemoryCreate } from "./composables/useUserScopeMemory";
import {
  useUIStore,
  useSettingsStore,
  useSessionStore,
  usePermissionStore,
  useStreamingStore,
  useSubagentStore,
  useQuestionStore,
  useFormStore,
  useDiffStore,
  useMemoryStore,
} from "./stores";
import { usePlanViewStore } from "./stores/usePlanViewStore";
import { useBindPlanStore } from "./stores/useBindPlanStore";
import { transcriptHasCard, useForgeRefusalStore } from "./stores/useForgeRefusalStore";
import { useContextInjectionStore } from "./stores/useContextInjectionStore";
import { useContextUsageStore } from "./stores/useContextUsageStore";
import { useSubscriptionUsageStore } from "./stores/useSubscriptionUsageStore";
import { useUsageStatsStore } from "./stores/useUsageStatsStore";
import { useConsolidationStore } from "./stores/useConsolidationStore";
import { useMemoryAuditStore } from "./stores/useMemoryAuditStore";
import { useBackgroundTaskStore } from "./stores/useBackgroundTaskStore";
import { useEditorStore } from "./stores/useEditorStore";
import { useTeamStore } from "./stores/useTeamStore";
import { useCompassStore } from "./stores/useCompassStore";
import { useBtwStore } from "./stores/useBtwStore";
import { useVoiceJarvisStore } from "./stores/useVoiceJarvisStore";
import { usePromptNavigatorStore } from "./stores/usePromptNavigatorStore";
import { useElicitationStore } from "./stores/useElicitationStore";
import { useExtensionUiStore } from "./stores/useExtensionUiStore";
import type { PermissionMode } from "@shared/types/settings";
import type { ChatMessage, RewindOption, RewindHistoryItem, RestorePoint } from "@shared/types/session";
import type { UserContentBlock } from "@shared/types/content";
import type { SteerRequest } from "@/utils/steer-command";
import type { PermissionUpdate } from "@shared/types/permissions";
import { isSwitchableToolGroup, type ToolGroup } from "@shared/types/tools";
import type { WorktreeAction } from "@shared/types/messages";
import type { SettingsAccountId } from "@shared/settings-sections";
import { visibleText } from "@shared/visible-text";
import ArtifactBundleDrop from "@/components/artifacts/ArtifactBundleDrop.vue";
import { useArtifactsStore } from "@/stores/useArtifactsStore";
import { isMcpToolName } from "@shared/tool-names";

const { postMessage, getState, setState } = usePlatformBridge();
const { t } = useI18n();
const { vt } = useLocalizedText();

initLocaleMessaging(postMessage);

const desktopBridge = window.damoclesBridge;
if (desktopBridge) reportModalLayers((layers) => desktopBridge.setModalLayers(layers));
const artifactsStore = useArtifactsStore();

const uiStore = useUIStore();
const connectionStore = useConnectionStore();
connectionStore.attach();
const chatHost = useChatHost();
const mcpWrites = useMcpPanelWrites();
const {
  isProcessing,
  showSettingsModal,
  settingsTarget,
  showMcpPanel,
  showToolsPanel,
  showMemoryPanel,
  turnStartedAt,
  showRewindTypeModal,
  showRewindBrowser,
  rewindHistoryItems,
  rewindRestorePoints,
  rewindHistoryLoading,
  rewindCanFork,
  selectedRewindItem,
  rewindMetadataLoading,
  authFailure,
  retryStatus,
} = storeToRefs(uiStore);
// The server whose resource picker is open over the MCP panel.
const mcpResourceServer = ref<string | null>(null);

const settingsStore = useSettingsStore();
const editorStore = useEditorStore();
const {
  currentSettings,
  mcpServers,
  mcpConfigErrors,
  mcpLocalUnignored,
  mcpToolExposureScopes,
  mcpRenamedToolRules,
  mcpConfigRevision,
  mcpWriteRequestId,
  mcpWriteError,
  mcpEnabled,
  toolsSnapshot,
  budgetWarning,
  contextWarning,
  showAllowanceNotice,
} = storeToRefs(settingsStore);

const sessionStore = useSessionStore();
const {
  selectedSessionId,
  selectedSessionDisplayName,
  storedSessions,
  hasMoreSessions,
  nextSessionsOffset,
  loadingMoreSessions,
  checkpointMessages,
  compactMarkers,
  cacheMissNotices,
  compactionAbortedNotices,
  thinkingDroppedNotices,
  sessionStats,
  isAwaitingUserAction,
  windDown,
} = storeToRefs(sessionStore);


const permissionStore = usePermissionStore();
const {
  currentPermission,
  pendingCount: pendingPermissionCount,
  pendingPlanApproval,
  isPlanOverlayVisible,
  pendingSkillApproval,
  approvedStatus,
} = storeToRefs(permissionStore);

const streamingStore = useStreamingStore();
const { messages, streamingMessageId } = storeToRefs(streamingStore);
const forgeRefusalStore = useForgeRefusalStore();
// A refusal whose shell card this transcript lacks (a nested agent's shell, or none) shows in the dock instead.
const dockForgeRefusals = computed(() => {
  if (forgeRefusalStore.refusals.size === 0) return [];
  return forgeRefusalStore.docked(transcriptHasCard(messages.value));
});
const { tool: expandedTool, owner: expandedToolOwner } = useExpandedTool();

const subagentStore = useSubagentStore();
const { subagents, expandedSubagent } = storeToRefs(subagentStore);
const runningTool = computed(() => runningToolName(messages.value, (id) => subagents.value[id]));

const questionStore = useQuestionStore();
const { pendingQuestion } = storeToRefs(questionStore);
const formStore = useFormStore();
const { pendingForm: pendingFormSchema } = storeToRefs(formStore);

const diffStore = useDiffStore();
const { expandedDiff } = storeToRefs(diffStore);

const memoryStore = useMemoryStore();
const { notes, observations, searchResults, hasMoreObservations, loadingObservations } =
  storeToRefs(memoryStore);

const planViewStore = usePlanViewStore();
const bindPlanStore = useBindPlanStore();
const { viewingPlan } = storeToRefs(planViewStore);

const contextInjectionStore = useContextInjectionStore();
const contextUsageStore = useContextUsageStore();
const subscriptionUsageStore = useSubscriptionUsageStore();
const usageStatsStore = useUsageStatsStore();
const consolidationStore = useConsolidationStore();
const memoryAuditStore = useMemoryAuditStore();
const backgroundTaskStore = useBackgroundTaskStore();
const teamStore = useTeamStore();
const compassStore = useCompassStore();
const btwStore = useBtwStore();
const askBtw = useBtwAsk();
const voiceJarvisStore = useVoiceJarvisStore();
const {
  firstRunRequired: voiceFirstRunRequired,
  modelDownload: voiceModelDownload,
  hasActiveDownload: voiceHasActiveDownload,
  showModelDownload: voiceShowModelDownload,
  pendingUpgrades: voicePendingUpgrades,
} = storeToRefs(voiceJarvisStore);

function handleVoiceFirstRunAccept(): void {
  postMessage({ type: "voiceAcceptFirstRunModal" });
  voiceJarvisStore.setFirstRunRequired(null);
}

function handleVoiceFirstRunCancel(): void {
  postMessage({ type: "voiceCancelFirstRunModal" });
  voiceJarvisStore.setFirstRunRequired(null);
}

function handleVoiceDownloadCancel(): void {
  postMessage({ type: "voiceCancelModelDownload" });
}

function handleVoiceLicenseOpen(url: string): void {
  postMessage({ type: "openExternalUrl", url });
}

function handleVoiceUpgradeAccept(modelIds: string[]): void {
  postMessage({ type: "voiceAcceptModelUpgrade", modelIds });
  voiceJarvisStore.clearPendingUpgrades();
}

function handleVoiceUpgradeDismiss(): void {
  postMessage({ type: "voiceDismissModelUpgrade" });
  voiceJarvisStore.clearPendingUpgrades();
}

const messageContainerRef = ref<HTMLElement | null>(null);
provide("messageScrollContainer", messageContainerRef);
const messageListRef = ref<InstanceType<typeof VirtualizedMessageList> | null>(null);
provideMessageListRef(messageListRef);
const chatHeaderRef = ref<InstanceType<typeof ChatHeader> | null>(null);
providePageHeading(() => chatHeaderRef.value?.title);
const designStore = useDesignStore();
// A system file dropped on a live desktop chat may be a bundle to import into it: an artifact while the chat writes artifacts,
// a design while design mode is on in a chat that is no design chat.
const bundleDrop = computed(() => {
  const designImports = toolsSnapshot.value.groups.some((group) => group.group === "design" && group.enabled) && designStore.design === null;
  return desktopBridge && (artifactsStore.enabled || designImports) && chatOffline() === undefined ? desktopBridge : undefined;
});
const themePromptStore = useThemePromptStore();
const chatInputRef = ref<InstanceType<typeof ChatInput> | null>(null);

const navigatorStore = usePromptNavigatorStore();
const { isOpen: isNavigatorOpen } = storeToRefs(navigatorStore);

const {
  isFollowing: isFollowingTranscript,
  scrollToBottom: followTranscript,
  jumpToLatest: jumpToLatestInTranscript,
} = useStickToBottom(messageContainerRef);

const compactMarkersList = computed(() => compactMarkers.value);

const cacheMissNoticesList = computed(() => cacheMissNotices.value);

const compactionAbortedNoticesList = computed(() => compactionAbortedNotices.value);

const thinkingDroppedNoticesList = computed(() => thinkingDroppedNotices.value);

useMessageHandler({
  chatInputRef,
  followTranscript,
});

function openRewindFlow() {
  if (uiStore.historyReadOnly) return;
  uiStore.openRewindBrowser();
  postMessage({ type: "requestRewindHistory" });
}

function handleBubbleRewind(message: ChatMessage) {
  if (!message.sdkMessageId || uiStore.historyReadOnly) return;
  uiStore.startDirectRewind(message);
  postMessage({ type: "requestRewindHistory" });
}

function handleEditAndResend(text: string) {
  navigatorStore.close();
  nextTick(() => chatInputRef.value?.setInput(text));
}

function handleNavigatorRewind(messageId: string) {
  const msg = streamingStore.messages.find((m) => m.id === messageId);
  if (!msg) return;
  navigatorStore.close();
  handleBubbleRewind(msg);
}

// Compaction entry id awaiting the legacy yes/no confirm — only checkpoint-less anchors route here.
const pendingCompactionRewindId = ref<string | null>(null);

// Boundary card + picker's checkpoint-less branch. Checkpoint-backed → full file-rewind modal (metadata
// hydrates once rewindHistory arrives); checkpoint-less → yes/no confirm.
function handleCompactionRewind(entryId: string) {
  if (uiStore.historyReadOnly) return;
  if (checkpointMessages.value.has(entryId)) {
    const marker = compactMarkers.value.find((m) => m.entryId === entryId);
    const timestamp = marker?.timestamp ?? Date.now();
    uiStore.startDirectCompactionRewind(entryId, timestamp);
    postMessage({ type: "requestRewindHistory" });
    return;
  }
  pendingCompactionRewindId.value = entryId;
}

function handleRewindBrowserSelect(item: RewindHistoryItem) {
  // Checkpoint-backed compaction → full modal (item already enriched); checkpoint-less → close picker
  // and open the conversation-only confirm; prompt anchor keeps its flow.
  if (item.kind === "compaction") {
    if (checkpointMessages.value.has(item.messageId)) {
      uiStore.selectRewindItem(item);
      return;
    }
    uiStore.closeRewindBrowser();
    handleCompactionRewind(item.messageId);
    return;
  }
  uiStore.selectRewindItem(item);
}

function handleUndoRewind(point: RestorePoint) {
  uiStore.closeRewindBrowser();
  postMessage({ type: "undoRewind", preRewindId: point.id });
}

function confirmCompactionRewind() {
  const entryId = pendingCompactionRewindId.value;
  pendingCompactionRewindId.value = null;
  if (!entryId) return;
  // Branch the pi tree at the compaction entry's parent → a forked panel replaying the full
  // pre-compaction conversation. Conversation-only (no file restore), no prompt to prefill.
  postMessage({ type: "rewindToMessage", userMessageId: entryId, option: "fork-conversation" });
}

function cancelCompactionRewind() {
  pendingCompactionRewindId.value = null;
}

useDoubleKeyStroke("Escape", () => {
  if (isNavigatorOpen.value) return;
  if (
    !showRewindTypeModal.value &&
    !showRewindBrowser.value &&
    !showSettingsModal.value &&
    !showMcpPanel.value &&
    mcpResourceServer.value === null &&
    !showToolsPanel.value &&
    !showMemoryPanel.value
  ) {
    openRewindFlow();
  }
});

function tryDispatchBtw(content: string | UserContentBlock[]): boolean {
  if (typeof content !== "string") return false;
  const btwMatch = content.trim().match(/^\/btw\s+(.+)$/s);
  if (!btwMatch) return false;
  askBtw(btwMatch[1]!);
  return true;
}

function handleSteer({ agentId, message, images }: SteerRequest, requestId: string) {
  postMessage({ type: "steerAgent", agentId, message, ...(images.length ? { images } : {}), requestId });
}

function handleOpenSubscriptionUsage() {
  subscriptionUsageStore.requestOverlay();
}

function tryInterceptUsage(content: string | UserContentBlock[]): boolean {
  if (typeof content !== "string") return false;
  if (content.trim() !== "/usage") return false;
  handleOpenSubscriptionUsage();
  return true;
}

function tryInterceptStats(content: string | UserContentBlock[]): boolean {
  if (typeof content !== "string") return false;
  if (content.trim() !== "/stats") return false;
  usageStatsStore.openOverlay();
  return true;
}

// The webview's own slash commands; the send and queue paths both call this, so they act the same mid-turn.
function tryInterceptLocalCommand(content: string | UserContentBlock[]): boolean {
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed === "/rewind" || trimmed.startsWith("/rewind ")) {
      openRewindFlow();
      return true;
    }
    if (trimmed === "/clear") {
      postMessage({ type: "clearSession" });
      return true;
    }
    if (trimmed === "/context") {
      handleOpenContextUsage();
      return true;
    }
  }
  return tryInterceptUsage(content) || tryInterceptStats(content) || tryDispatchBtw(content);
}

function handleSendMessage(content: string | UserContentBlock[], includeIdeContext: boolean, terminalAttachmentIds: string[]) {
  if (tryInterceptLocalCommand(content)) return;

  postMessage({ type: "sendMessage", content, sessionId: sessionStore.sendTargetSessionId, includeIdeContext, ...(terminalAttachmentIds.length > 0 ? { terminalAttachmentIds } : {}) });
  permissionStore.clearApprovedStatus();
  followTranscript();
  // Main holds a send while the host is away; no turn starts until it reconnects.
  if (!connectionStore.away) uiStore.setProcessing(true);
}

function handleWorktreeAction(action: WorktreeAction) {
  postMessage({ type: "worktreeAction", action });
}

// A send core gave back before the composer mounted lands in it as soon as it does.
watch(chatInputRef, (composer) => {
  const returned = uiStore.returnedPrompt;
  if (!composer || !returned) return;
  uiStore.returnedPrompt = null;
  composer.restoreQueued(returned);
});
watch(chatInputRef, (composer) => {
  const appended = uiStore.appendedPrompt;
  if (!composer || !appended) return;
  uiStore.appendedPrompt = null;
  for (const text of appended) composer.appendPrompt(text);
});
// A remote chat main shows from its session mirror while its host is offline; no core answers it, so its composer is read-only.
const offline = chatOffline();
// A prompt waits for an answer the host cannot take while it is away.
const elicitationStore = useElicitationStore();
const extensionUiStore = useExtensionUiStore();
const hasPendingPrompt = computed(() => Boolean(
  currentPermission.value || pendingQuestion.value || pendingFormSchema.value || pendingSkillApproval.value
  || permissionStore.pendingSignIns.length > 0 || elicitationStore.pendingElicitations.length > 0 || extensionUiStore.current
  || designStore.versionPrompts.length > 0 || designStore.approvalPrompts.length > 0
  || themePromptStore.changePrompts.length > 0 || themePromptStore.screenshotPrompts.length > 0 || themePromptStore.installPrompts.length > 0,
));
// On desktop a resuming chat's composer waits for core to say where the chat works, so the wrong one never shows.
const composerAwaitsPlace = computed(() => uiStore.placePending && offline === undefined);
// The empty composer's height in rem, kept in the page state so a restored page's placeholder has it before any composer mounts.
const composerHeight = ref(getState<{ composerHeight?: number }>()?.composerHeight ?? null);
useResizeObserver(() => chatInputRef.value?.$el as HTMLElement | undefined, ([entry]) => {
  const blockSize = entry?.borderBoxSize[0]?.blockSize;
  // A draft's height is not the height the composer mounts with, which is empty.
  if (blockSize === undefined || chatInputRef.value?.isEmpty !== true) return;
  const rem = Math.round((blockSize / remPx(1)) * 16) / 16;
  if (rem === composerHeight.value) return;
  composerHeight.value = rem;
  setState({ ...getState<Record<string, unknown>>(), composerHeight: rem });
});
const placeholderStyle = computed(() => (composerHeight.value === null ? undefined : { height: `${composerHeight.value}rem` }));
// Core refuses sends while a finish action runs on this chat's worktree; the composer says why and keeps the draft.
const sendBlocked = computed(() => {
  const finishing = uiStore.worktree?.finishing;
  return finishing ? t(`worktree.finishing.${finishing}`) : undefined;
});
// Core counts the other chats working in this chat's worktree; the webview never infers it.
const sharedWorktree = computed(() => {
  const state = uiStore.worktree;
  if (!state || state.phase !== "ready" || state.place !== "worktree" || !state.branch || !state.sharedWith) return null;
  return { leaf: visibleText(branchLeaf(state.branch)), branch: visibleText(state.branch), n: state.sharedWith };
});

function handleQueueMessage(content: string | UserContentBlock[]) {
  if (tryInterceptLocalCommand(content)) return;
  postMessage({ type: "queueMessage", content, sessionId: sessionStore.currentSessionId });
  followTranscript();
}

function handleModeChange(mode: PermissionMode) {
  postMessage({ type: "setPermissionMode", mode });
  settingsStore.setPermissionMode(mode);
}

function handleToggleDangerouslySkipPermissions() {
  const newValue = !currentSettings.value.dangerouslySkipPermissions;
  postMessage({ type: "setDangerouslySkipPermissions", enabled: newValue });
  settingsStore.setDangerouslySkipPermissions(newValue);
}

function handleCancel() {
  postMessage({ type: "cancelSession" });
}

// The panel is cleared on the host's `resumeAccepted`, since the host refuses a conversation another panel holds.
function handleSessionSelect(sessionId: string) {
  if (!storedSessions.value.some((s) => s.id === sessionId)) return;
  postMessage({ type: "resumeSession", sessionId });
}

function handleSessionRename(sessionId: string, newName: string) {
  if (selectedSessionId.value === sessionId) {
    sessionStore.setSelectedSession(sessionId, newName);
  }
  postMessage({ type: "renameSession", sessionId, newName });
}

function handleSessionDelete(sessionId: string) {
  postMessage({ type: "deleteSession", sessionId });
}

function handleSessionTag(sessionId: string, tag: string | null) {
  postMessage({ type: "tagSession", sessionId, tag });
}

/** The session-list messages declare `selectedSessionId` as optional, so with no selection the key
 *  is omitted rather than sent as an explicit undefined. */
function selectedSessionIdField(): { selectedSessionId?: string } {
  const id = selectedSessionId.value;
  return id ? { selectedSessionId: id } : {};
}

function handleSessionLoadMore() {
  if (!hasMoreSessions.value || loadingMoreSessions.value) return;
  sessionStore.setLoadingMoreSessions(true);
  postMessage({
    type: "requestMoreSessions",
    offset: nextSessionsOffset.value,
    ...selectedSessionIdField(),
  });
}

function handleSessionSearch(query: string, offset: number = 0) {
  if (query.trim()) {
    if (offset > 0) {
      sessionStore.setLoadingMoreSessions(true);
    }
    postMessage({ type: "searchSessions", query, offset, ...selectedSessionIdField() });
  } else {
    sessionStore.setLoadingMoreSessions(true);
    postMessage({ type: "requestMoreSessions", offset: 0, ...selectedSessionIdField() });
  }
}

function handleSessionPickerOpen() {
  if (selectedSessionId.value) {
    postMessage({ type: "requestMoreSessions", offset: 0, selectedSessionId: selectedSessionId.value });
  }
}

function handleSetPermissionMode(mode: PermissionMode) {
  postMessage({ type: "setPermissionMode", mode });
  settingsStore.setPermissionMode(mode);
}

const handleOpenSettings = useOpenSettings();

function handleOpenAccount(account: SettingsAccountId) {
  openSettings({ settingsStore, uiStore }, postMessage, { section: "accounts", account });
}

function handleOpenSessionLog() {
  postMessage({ type: "openSessionLog" });
}

function handleOpenPlan() {
  postMessage({ type: "openSessionPlan" });
}

function handleOpenContextUsage() {
  contextUsageStore.openOverlay();
  postMessage({ type: "requestContextUsage" });
}

function handleOpenConsolidation() {
  consolidationStore.openOverlay();
  postMessage({ type: "requestConsolidationPreview" });
}

function handleOpenBackgroundTasks() {
  backgroundTaskStore.openOverlay();
}

function handleViewContext(promptIndex: number) {
  contextInjectionStore.openOverlay(promptIndex);
  postMessage({ type: "requestContextInjection", promptIndex });
}

function handleOpenBrowser() {
  postMessage({ type: "openBrowser" });
}

function handleBindPlan() {
  // A fresh panel always has a runtime session id, so the extension's id guard can't tell "not started
  // yet" apart from a real session. An empty conversation is the reliable signal there's nothing to bind
  // a plan to — match view-plan's informational behavior with a toast instead of opening the picker.
  if (messages.value.length === 0) {
    toast.info(t("toast.noSessionToBindPlan"));
    return;
  }
  bindPlanStore.open();
  postMessage({ type: "requestPlanFileCandidates" });
}

function handleOpenAgentLog(agentId: string) {
  postMessage({ type: "openAgentLog", agentId });
}

function handleOpenMcpPanel() {
  if (uiStore.openMcpPanel()) {
    postMessage({ type: "requestMcpStatus" });
  }
}

function handleSetMcpRemoteAvailable(serverName: string, available: boolean) {
  postMessage({ type: "mcpSetRemoteAvailable", serverName, available });
}

function focusComposer() {
  void nextTick(() => chatInputRef.value?.focus());
}

// As VS Code's picker hands its pick to the chat, an attach closes the picker and the panel; the chip lands in the composer.
// The overlays hand focus back to their openers as they unmount, so the composer takes it after that flush.
function handleMcpResourceAttached() {
  mcpResourceServer.value = null;
  uiStore.closeMcpPanel();
  void nextTick(() => chatInputRef.value?.focus());
}

// The picker's rows and requests belong to the servers of the folder it opened in; another folder or server set retires it.
watch(
  [
    () => settingsStore.panelWorkspaceFolderKey,
    () => uiStore.worktree?.place,
    () => mcpServers.value.map((server) => server.name).sort().join("\n"),
  ],
  () => {
    mcpResourceServer.value = null;
  },
);

function handleReconnectMcpServer(serverName: string) {
  postMessage({ type: "reconnectMcpServer", serverName });
}

function handleAuthenticateMcpServer(serverName: string) {
  postMessage({ type: "authenticateMcpServer", serverName });
}

function handleReauthenticateMcpServer(serverName: string) {
  postMessage({ type: "reauthenticateMcpServer", serverName });
}

function handleSignOutMcpServer(serverName: string) {
  postMessage({ type: "signOutMcpServer", serverName });
}

function handleOpenMcpConfigFile(filePath: string, line: number | null) {
  // These files live outside the workspace (`~/.damocles/mcp.json`), which the existing openFile
  // handler already allows and documents — no second, laxer path is introduced for this.
  postMessage(line === null ? { type: "openFile", filePath } : { type: "openFile", filePath, line });
}

function handleOpenToolsPanel() {
  if (uiStore.openToolsPanel()) {
    postMessage({ type: "requestToolStatus" });
  }
}

// after a failed write the switch shows core's last status, and core is asked for a fresh one
const toolSwitches = useToolSwitchWrites(() => postMessage({ type: "requestToolStatus" }));

function handleToggleTool(toolName: string, enabled: boolean) {
  toolSwitches.setTool(toolName, enabled);
}

function handleToggleToolGroup(group: ToolGroup, enabled: boolean) {
  if (isSwitchableToolGroup(group)) toolSwitches.setGroup(group, enabled);
}

function handleTypeSelected(option: RewindOption) {
  if (option === "cancel") {
    uiStore.cancelTypeSelection();
    return;
  }

  if (selectedRewindItem.value) {
    // A compaction fork must NOT prefill the summary as a prompt — omit promptContent for compaction
    // items (only prompt anchors carry a prompt to restore).
    const isCompaction = selectedRewindItem.value.kind === "compaction";
    postMessage({
      type: "rewindToMessage",
      userMessageId: selectedRewindItem.value.messageId,
      option,
      ...(isCompaction ? {} : { promptContent: selectedRewindItem.value.content }),
    });
    uiStore.cancelRewind();
  }
  uiStore.closeRewindTypeModal();
}

function handlePermissionApproval(
  toolUseId: string,
  approved: boolean,
  options?: { acceptAll?: boolean; customMessage?: string; updatedPermissions?: PermissionUpdate[] },
) {
  // Any agent's edit prompt switches the whole chat, so every agent's later edits auto-approve.
  if (options?.acceptAll) {
    handleSetPermissionMode("acceptEdits");
  }

  // JSON round-trip to strip Vue reactive proxies before postMessage. JSON.parse is `any` by
  // definition, so the round-trip result is re-asserted as the type that went in.
  const updatedPermissions: PermissionUpdate[] | undefined = options?.updatedPermissions
    ? (JSON.parse(JSON.stringify(options.updatedPermissions)) as PermissionUpdate[])
    : undefined;

  postMessage({
    type: "approveEdit",
    toolUseId,
    approved,
    ...(options?.customMessage !== undefined && { customMessage: options.customMessage }),
    ...(updatedPermissions ? { updatedPermissions } : {}),
  });
  permissionStore.settleAnswer(toolUseId, approved, updatedPermissions !== undefined);
}

function handleQuestionSubmit(answers: Record<string, string>, annotations?: import("@shared/types/permissions").QuestionAnnotations) {
  if (pendingQuestion.value) {
    postMessage({
      type: "answerQuestion",
      toolUseId: pendingQuestion.value.toolUseId,
      answers,
      ...(annotations && { annotations }),
    });
    questionStore.clearQuestion();
  }
}

function handleQuestionCancel() {
  if (pendingQuestion.value) {
    postMessage({
      type: "answerQuestion",
      toolUseId: pendingQuestion.value.toolUseId,
      answers: null,
    });
    questionStore.clearQuestion();
  }
}

function handleFormSubmit(values: import("@shared/types/forms").FormValues) {
  if (formStore.pendingForm) {
    postMessage({
      type: "answerForm",
      toolUseId: formStore.pendingForm.toolUseId,
      values,
    });
    formStore.clearForm();
  }
}

function handleFormCancel() {
  if (formStore.pendingForm) {
    postMessage({
      type: "answerForm",
      toolUseId: formStore.pendingForm.toolUseId,
      values: null,
    });
    formStore.clearForm();
  }
}

function handleOpenMemoryPanel() {
  uiStore.openMemoryPanel();
}

const userScopeMemory = useUserScopeMemory();

function handleCreateMemory(payload: MemoryCreate) {
  postMessage(userScopeMemory.createMessage(payload));
}

function handleLoadMoreObservations() {
  if (memoryStore.loadingObservations || !memoryStore.hasMoreObservations) return;
  memoryStore.loadingObservations = true;
  postMessage({
    type: "requestMoreObservations",
    ...(memoryStore.observationCursor ? { cursor: memoryStore.observationCursor } : {}),
  });
}

function handleDismissBudgetWarning() {
  settingsStore.dismissBudgetWarning();
}

function handleDismissContextWarning() {
  if (contextWarning.value?.autoCompactTriggered) {
    postMessage({ type: "cancelAutoCompact" });
  }
  settingsStore.dismissContextWarning();
}

function handlePlanApprove(options: { approvalMode: "acceptEdits" | "manual"; clearContext?: boolean }) {
  if (!pendingPlanApproval.value) return;
  const { toolUseId } = pendingPlanApproval.value;
  streamingStore.updateToolStatus(toolUseId, "completed");
  permissionStore.storePlanApproval(toolUseId, options.approvalMode);
  postMessage({
    type: "approvePlan",
    toolUseId,
    approved: true,
    approvalMode: options.approvalMode,
    ...(options.clearContext !== undefined && { clearContext: options.clearContext }),
  });
  permissionStore.clearPendingPlanApproval();
}

function handlePlanFeedback(feedback: string) {
  if (!pendingPlanApproval.value) return;
  const toolUseId = pendingPlanApproval.value.toolUseId;
  streamingStore.updateToolStatus(toolUseId, "denied", { feedback });
  postMessage({
    type: "approvePlan",
    toolUseId,
    approved: false,
    feedback,
  });
  permissionStore.clearPendingPlanApproval();
}

function handlePlanCancel() {
  if (!pendingPlanApproval.value) return;
  const toolUseId = pendingPlanApproval.value.toolUseId;
  streamingStore.updateToolStatus(toolUseId, "denied");
  postMessage({
    type: "approvePlan",
    toolUseId,
    approved: false,
  });
  permissionStore.clearPendingPlanApproval();
}

function handlePlanDismiss() {
  permissionStore.hidePlanOverlay();
}

onKeyStroke(
  "Escape",
  (e) => {
    if (isNavigatorOpen.value) return;
    // Same document node as the overlay listeners, where their stopPropagation cannot reach this one.
    if (hasOpenOverlay()) return;
    if (pendingPlanApproval.value && !isPlanOverlayVisible.value) {
      e.stopPropagation();
      e.preventDefault();
      handlePlanCancel();
    }
  },
  { target: document },
);

function handleSkillApprove(approved: boolean, options?: { approvalMode?: "acceptEdits" | "manual"; customMessage?: string }) {
  if (!pendingSkillApproval.value) return;
  const toolUseId = pendingSkillApproval.value.toolUseId;

  if (approved) {
    streamingStore.updateToolStatus(toolUseId, "completed");
  } else {
    streamingStore.updateToolStatus(toolUseId, "denied", options?.customMessage !== undefined ? { feedback: options.customMessage } : {});
  }

  if (options?.approvalMode === "acceptEdits" && settingsStore.currentSettings.permissionMode !== "plan") {
    handleSetPermissionMode("acceptEdits");
  }

  postMessage({
    type: "approveSkill",
    toolUseId,
    approved,
    ...(options?.approvalMode !== undefined && { approvalMode: options.approvalMode }),
    ...(options?.customMessage !== undefined && { customMessage: options.customMessage }),
  });
  permissionStore.clearPendingSkillApproval();
}

const rewindMessagePreview = computed(() => {
  return selectedRewindItem.value?.content.slice(0, 100) || "";
});

// A side question is a `/btw` prompt; once one exists, the same entry reopens its answer.
function handleSideQuestion() {
  chatInputRef.value?.prependInput("/btw ");
}

const HEADER_ACTIONS: Record<HeaderAction, () => void> = {
  consolidation: handleOpenConsolidation,
  viewPlan: handleOpenPlan,
  bindPlan: handleBindPlan,
  memory: handleOpenMemoryPanel,
  browser: handleOpenBrowser,
  mcp: handleOpenMcpPanel,
  tools: handleOpenToolsPanel,
  rewind: openRewindFlow,
  sideQuestion: handleSideQuestion,
  viewAside: () => btwStore.openOverlay(),
  context: handleOpenContextUsage,
  usage: handleOpenSubscriptionUsage,
  stats: () => usageStatsStore.openOverlay(),
  settings: () => handleOpenSettings(),
  terminal: () => postMessage({ type: "toggleTerminal" }),
  reviewChanges: () => postMessage({ type: "openChatReview", scope: "chat" }),
  askForDashboard: () => chatInputRef.value?.appendPrompt(t("artifacts.gallery.dashboardPrompt")),
};

const isEmptyConversation = computed(() => messageListRef.value?.isEmpty === true);

const windDownLine = computed(() => (windDown.value ? windDownText(windDown.value, t) : undefined));

const statusOverride = computed(() => {
  if (contextWarning.value?.autoCompactTriggered) return t('context.autoCompacting');
  if (retryStatus.value) return t('status.retrying', { attempt: retryStatus.value.attempt, max: retryStatus.value.maxAttempts });
  return undefined;
});

// A suggestion sends at once, as the reference's chips do, without touching the draft.
function handleSuggestion(prompt: string): boolean {
  return chatInputRef.value?.sendPrompt(prompt) ?? false;
}
provideSendPrompt(handleSuggestion);

</script>

<template>
  <!-- Scrolls when the dock outgrows the page: a dock card is at most 70dvh, so each one can always be brought whole into view.
       Its scrollbar takes no room: the narrowest host panel (170px) has no width to give one. The panel marker takes the chat
       panel's adapted text over a desktop wallpaper (D124). -->
  <div
    class="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-(--d-pane-chat) text-(--d-text) [scrollbar-width:none]"
    data-wallpaper-panel="chat"
  >
    <ArtifactBundleDrop
      v-if="bundleDrop"
      :bridge="bundleDrop"
    />
    <ChatHeader
      ref="chatHeaderRef"
      :pinned-prompt="messageListRef?.hiddenPin ?? null"
      @action="(action: HeaderAction) => HEADER_ACTIONS[action]()"
      @restore-pin="messageListRef?.restorePin()"
    >
      <template
        v-if="settingsStore.hostCapabilities.historyInPanel"
        #history
      >
        <SessionHistoryDropdown
          :sessions="storedSessions"
          :selected-session-id="selectedSessionId"
          :selected-session-name="selectedSessionDisplayName"
          :has-more="hasMoreSessions"
          :loading="loadingMoreSessions"
          @select="handleSessionSelect"
          @rename="handleSessionRename"
          @delete="handleSessionDelete"
          @tag="handleSessionTag"
          @load-more="handleSessionLoadMore"
          @search="handleSessionSearch"
          @open="handleSessionPickerOpen"
        />
      </template>
    </ChatHeader>
    <DesignHeader
      v-if="designStore.design"
      :design="designStore.design"
    />
    <ConnectionBanner />

    <!-- Positions and clips the scroll-to-bottom button and the toaster, shadows included: paint over a docked trusted card holds it. -->
    <div
      class="relative min-h-0 flex-1 overflow-clip"
      data-testid="transcript-frame"
    >
      <Toaster
        position="top-right"
        :duration="4000"
      />

      <!-- Marked as the overlay return-focus region: a transcript row can be recycled away while an overlay opened from it is up. -->
      <div
        ref="messageContainerRef"
        data-overlay-return-focus
        tabindex="-1"
        class="h-full overflow-y-auto message-container focus-visible:outline-hidden"
      >
        <EmptyState
          v-if="isEmptyConversation"
          @pick="handleSuggestion"
        />
        <VirtualizedMessageList
          ref="messageListRef"
          :messages="messages"
          :streaming-message-id="streamingMessageId"
          :compact-markers="compactMarkersList"
          :cache-miss-notices="cacheMissNoticesList"
          :compaction-aborted-notices="compactionAbortedNoticesList"
          :thinking-dropped-notices="thinkingDroppedNoticesList"
          :checkpoint-messages="checkpointMessages"
          :subagents="subagents"
          @rewind="handleBubbleRewind"
          @rewind-to-compaction="handleCompactionRewind"
          @expand-subagent="subagentStore.expandSubagent"
          @view-context="handleViewContext"
        />
      </div>

      <Transition name="t-pop">
        <JumpToLatestButton
          v-if="!isFollowingTranscript && !isEmptyConversation"
          class="absolute bottom-3.5 inset-e-5 z-10"
          @click="jumpToLatestInTranscript"
        />
      </Transition>
    </div>

    <!-- The bottom dock, top to bottom as in Chat Panel.dc.html: banners, prompts, plan banner, status row, status strip, composer. -->
    <!-- Isolated: the stacking context that keeps every item's shadow (.d-dock-shadow) under every item's body. -->
    <div
      class="isolate shrink-0 pb-3.5 pt-2"
      data-testid="chat-dock"
    >
      <div class="chat-column flex flex-col gap-2">
        <TransitionGroup
          name="t-up"
          tag="div"
          class="flex flex-col gap-2 empty:hidden"
        >
          <BudgetWarning
            v-if="budgetWarning"
            key="budget"
            :current-spend="budgetWarning.currentSpend"
            :limit="budgetWarning.limit"
            :exceeded="budgetWarning.exceeded"
            @dismiss="handleDismissBudgetWarning"
          />
          <ContextWarningBanner
            v-if="contextWarning"
            key="context"
            :level="contextWarning.level"
            :auto-compact-triggered="contextWarning.autoCompactTriggered"
            @dismiss="handleDismissContextWarning"
          />
          <AllowanceUnavailableBanner
            v-if="showAllowanceNotice"
            key="allowance"
            @dismiss="settingsStore.dismissAllowanceNotice()"
          />
          <AuthFailureBanner
            v-if="authFailure"
            key="auth"
            :failure="authFailure"
            @open-account="handleOpenAccount"
            @dismiss="uiStore.dismissAuthFailure"
          />
          <ForgeRefusedNotice
            v-for="docked in dockForgeRefusals"
            :key="`forge-refused-${docked.refusal.refused.serverId}-${docked.refusal.refused.reason}`"
            :refusal="docked.refusal"
            dismissible
            @dismiss="forgeRefusalStore.dismiss(docked.toolCallIds)"
          />
          <McpRenamedRulesBanner
            v-if="mcpRenamedToolRules.length > 0"
            key="mcp-renamed"
            :notices="mcpRenamedToolRules"
            @open-file="(path: string) => handleOpenMcpConfigFile(path, null)"
            @open-setting="(key: string) => postMessage({ type: 'openSettings', query: key })"
            @dismiss="settingsStore.dismissMcpRenamedToolRules()"
          />
        </TransitionGroup>

        <Transition name="t-tuck">
          <p
            v-if="connectionStore.awayShown && hasPendingPrompt && chatHost"
            role="status"
            class="flex items-center gap-1.5 px-1 text-11.5 text-(--d-warning-text)"
            data-testid="prompts-away-hint"
          >
            <CloudOff
              aria-hidden="true"
              class="size-3 shrink-0"
            />
            <span class="min-w-0 text-pretty">{{ t('remote.queue.answerLater', { host: chatHost.name }) }}</span>
          </p>
        </Transition>
        <!-- An answer could not reach core while the host is away: the prompts stay readable but take no input. -->
        <div
          class="d-dim-transition flex flex-col gap-2 empty:hidden"
          :class="{ 'opacity-(--d-opacity-disabled)': connectionStore.awayShown }"
          :inert="connectionStore.away"
          data-testid="chat-prompts"
        >
          <!-- Permission Prompt (queue - shows one at a time) -->
          <Transition name="t-up">
            <PermissionPrompt
              v-if="currentPermission"
              :visible="true"
              :tool-use-id="currentPermission.toolUseId"
              :tool-name="currentPermission.toolName"
              :tool-input="currentPermission.toolInput"
              :file-path="currentPermission.filePath"
              :prompt="currentPermission.prompt"
              :image-model="currentPermission.imageModel"
              :patch="currentPermission.patch"
              :patch-omitted="currentPermission.patchOmitted"
              :unsaved-changes="currentPermission.unsavedChanges"
              :command="currentPermission.command"
              :owner="currentPermission.owner"
              :agent-description="currentPermission.agentDescription"
              :suggestions="currentPermission.suggestions"
              :title="currentPermission.title"
              :subtitle="currentPermission.subtitle"
              :facts="currentPermission.facts"
              :content="currentPermission.content"
              :always-allow-label="currentPermission.alwaysAllowLabel"
              :control-file="currentPermission.controlFile"
              :queue-position="1"
              :queue-total="pendingPermissionCount"
              @approve="(approved, options) => currentPermission && handlePermissionApproval(currentPermission.toolUseId, approved, options)"
            />
          </Transition>

          <p
            v-if="approvedStatus && !currentPermission"
            role="status"
            class="d-swap-in rounded-10 border border-(--d-border) bg-(--d-card) px-3 py-2 text-xs text-(--d-muted)"
            data-testid="permission-approved-status"
          >
            {{ vt(approvedStatus) }}
          </p>

          <!-- Question Prompt for AskUserQuestion tool -->
          <Transition name="t-up">
            <QuestionPrompt
              v-if="pendingQuestion"
              :visible="true"
              @submit="handleQuestionSubmit"
              @cancel="handleQuestionCancel"
            />
          </Transition>

          <!-- Input Form Prompt for BrowserRequestInput tool -->
          <Transition name="t-up">
            <FormPrompt
              v-if="pendingFormSchema"
              :visible="true"
              @submit="handleFormSubmit"
              @cancel="handleFormCancel"
            />
          </Transition>

          <!-- Webview-bridged dialogs for pi-extension ctx.ui.* (US-026) -->
          <ExtensionUiDialog />

          <!-- Skill Approval Prompt for Skill tool -->
          <Transition name="t-up">
            <SkillApprovalPrompt
              v-if="pendingSkillApproval"
              :visible="true"
              :request-id="pendingSkillApproval.toolUseId"
              :skill-name="pendingSkillApproval.skillName"
              :skill-description="pendingSkillApproval.skillDescription"
              @approve="handleSkillApprove"
            />
          </Transition>

          <!-- Elicitation Prompt for MCP server input requests -->
          <ElicitationPrompt />

          <SignInPrompt />

          <DesignVersionPrompt />

          <DesignApprovalPrompt @release-focus="focusComposer" />

          <ThemeChangePrompt
            v-if="themePromptStore.changePrompts.length > 0"
            @release-focus="focusComposer"
          />

          <ThemeScreenshotPrompt
            v-if="themePromptStore.screenshotPrompts.length > 0"
            @release-focus="focusComposer"
          />

          <ThemeInstallPrompt
            v-if="themePromptStore.installPrompts.length > 0"
            @release-focus="focusComposer"
          />
        </div>

        <!-- Outside the dimmed prompts: Revoke ends the grant whether or not the chat's host is connected. -->
        <Transition name="t-up">
          <ThemeScreenshotGrantStrip
            v-if="themePromptStore.screenshotGrant"
            @release-focus="focusComposer"
          />
        </Transition>

        <PlanReadyBanner />

        <StatusBar
          :is-processing="isProcessing"
          :awaiting-user-action="isAwaitingUserAction"
          :current-tool-name="runningTool ?? undefined"
          :turn-started-at="turnStartedAt ?? undefined"
          :status-override="statusOverride"
          :wind-down="windDownLine"
          :active-hooks="uiStore.activeHooks"
        />

        <ComposerStatusStrip
          :stats="sessionStats"
          @open-log="handleOpenSessionLog"
          @open-context-usage="handleOpenContextUsage"
          @open-background-tasks="handleOpenBackgroundTasks"
        />

        <WorktreeComposerStatus
          v-if="uiStore.worktree"
          :state="uiStore.worktree"
          @action="handleWorktreeAction"
        />

        <HeldMessageChips />

        <!-- The empty composer's height and still, so the dock never jumps and nothing flashes while the place is unknown. -->
        <div
          v-if="composerAwaitsPlace"
          aria-hidden="true"
          class="shrink-0"
          :style="placeholderStyle"
          data-testid="composer-placeholder"
        />
        <!-- Rule 18 and PD-36: a read-only chat's card takes the composer's place. -->
        <Transition
          v-else
          name="t-up"
          mode="out-in"
        >
          <MirroredChatCard
            v-if="offline"
            :host-name="offline.hostName"
            :outdated="chatHost?.update?.outdated"
          />
          <WorktreeDeletedCard
            v-else-if="uiStore.worktree?.phase === 'deleted'"
            @new-chat="postMessage({ type: 'worktreeAction', action: 'newChatInProject' })"
          />
          <DesignSupersededCard
            v-else-if="designStore.design?.superseded"
            :design-id="designStore.design.designId"
          />
          <ChatInput
            v-else
            ref="chatInputRef"
            :is-processing="isProcessing"
            :permission-mode="currentSettings.permissionMode"
            :dangerously-skip-permissions="currentSettings.dangerouslySkipPermissions"
            :settings-open="showSettingsModal"
            :send-blocked="sendBlocked"
            @send="handleSendMessage"
            @queue="handleQueueMessage"
            @steer="handleSteer"
            @cancel="handleCancel"
            @change-mode="handleModeChange"
            @toggle-dangerously-skip-permissions="handleToggleDangerouslySkipPermissions"
          >
            <template #chips>
              <Transition name="t-chip">
                <WorktreePendingChip
                  v-if="uiStore.worktree?.phase === 'pending' && uiStore.worktree.branch"
                  :branch="uiStore.worktree.branch"
                  :uncommitted="uiStore.worktree.uncommittedCount"
                  @cancel="postMessage({ type: 'worktreeAction', action: 'cancelOptIn' })"
                />
              </Transition>
              <Transition name="t-tuck">
                <p
                  v-if="sendBlocked"
                  role="status"
                  class="flex items-center gap-1.5 px-3.5 pt-2.5 text-11.5 text-(--d-warning-text)"
                  data-testid="composer-worktree-finishing"
                >
                  <LoaderCircle
                    aria-hidden="true"
                    class="d-spinning size-3 shrink-0"
                  />
                  <span class="min-w-0 text-pretty">{{ sendBlocked }}</span>
                </p>
              </Transition>
              <Transition name="t-tuck">
                <p
                  v-if="sharedWorktree && !sendBlocked"
                  class="flex min-w-0 items-center gap-1.5 px-3.5 pt-2.5 text-11.5 text-(--d-faint-text)"
                  :title="t('worktree.branchTitle', { branch: sharedWorktree.branch })"
                  data-testid="composer-worktree-shares"
                >
                  <Users
                    aria-hidden="true"
                    class="size-3 shrink-0"
                  />
                  <i18n-t
                    keypath="worktree.shares"
                    :plural="sharedWorktree.n"
                    tag="span"
                    class="min-w-0 truncate"
                    scope="global"
                  >
                    <template #leaf>
                      <span
                        class="font-mono text-(--d-accent-text)"
                        dir="ltr"
                      >{{ sharedWorktree.leaf }}</span>
                    </template>
                    <template #n>
                      {{ sharedWorktree.n }}
                    </template>
                  </i18n-t>
                </p>
              </Transition>
            </template>
          </ChatInput>
        </Transition>
      </div>
    </div>

    <SettingsModal
      v-if="showSettingsModal && settingsStore.hostCapabilities.settingsInPanel"
      :host="PANEL_HOST_SETTINGS"
      :footer="{ kind: 'hostSettings' }"
      backdrop="blur"
      :target="settingsTarget ?? undefined"
      @closed="uiStore.closeSettingsModal()"
      @open-host-settings="postMessage({ type: 'openSettings' })"
    />

    <Transition
      name="t-overlay"
      appear
    >
      <McpStatusPanel
        v-if="showMcpPanel"
        :servers="mcpServers"
        :config-errors="mcpConfigErrors"
        :local-mcp-unignored="mcpLocalUnignored"
        :tool-exposure-scopes="mcpToolExposureScopes"
        :config-revision="mcpConfigRevision"
        :mcp-enabled="mcpEnabled"
        :mcp-write-in-flight="mcpWriteRequestId !== null"
        :mcp-write-error="mcpWriteError"
        :host="chatHost"
        @close="uiStore.closeMcpPanel()"
        @toggle="mcpWrites.toggle"
        @toggle-enabled="mcpWrites.setEnabled"
        @set-tool-exposure="mcpWrites.setToolExposure"
        @set-resource-exposure="mcpWrites.setResourceExposure"
        @reconnect="handleReconnectMcpServer"
        @authenticate="handleAuthenticateMcpServer"
        @reauthenticate="handleReauthenticateMcpServer"
        @sign-out="handleSignOutMcpServer"
        @reload-config="mcpWrites.reloadConfig"
        @trust-project="postMessage({ type: 'setProjectTrusted' })"
        @add-server="mcpWrites.addServer"
        @update-server="mcpWrites.updateServer"
        @delete-server="mcpWrites.deleteServer"
        @open-file="handleOpenMcpConfigFile"
        @browse-resources="mcpResourceServer = $event"
        @set-remote-available="handleSetMcpRemoteAvailable"
        @open-host-settings="postMessage({ type: 'openAppSettings', section: 'integrations', scope: 'machine' })"
      />
    </Transition>

    <Transition
      name="t-overlay"
      appear
    >
      <McpResourcePicker
        v-if="mcpResourceServer !== null"
        :server-name="mcpResourceServer"
        @close="mcpResourceServer = null"
        @attached="handleMcpResourceAttached"
      />
    </Transition>

    <!-- Memory Panel (full-screen overlay) -->
    <Transition
      name="t-overlay"
      appear
    >
      <MemoryPanel
        v-if="showMemoryPanel"
        :notes="notes"
        :observations="observations"
        :search-results="searchResults"
        :has-more-observations="hasMoreObservations"
        :loading-observations="loadingObservations"
        @close="uiStore.closeMemoryPanel()"
        @create="handleCreateMemory"
        @load-more-observations="handleLoadMoreObservations"
      />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <MemoryAuditOverlay
        v-if="memoryAuditStore.isOverlayOpen"
        @close="memoryAuditStore.closeOverlay()"
      />
    </Transition>

    <Transition
      name="t-overlay"
      appear
    >
      <ToolsStatusPanel
        v-if="showToolsPanel"
        :snapshot="toolsSnapshot"
        @close="uiStore.closeToolsPanel()"
        @toggle="handleToggleTool"
        @toggle-group="handleToggleToolGroup"
        @trust-project="postMessage({ type: 'setProjectTrusted' })"
      />
    </Transition>

    <!-- Rewind Type Modal (pick rewind type first) -->
    <RewindConfirmModal
      :visible="showRewindTypeModal"
      :can-fork="rewindCanFork"
      :kind="selectedRewindItem?.kind"
      :message-preview="rewindMessagePreview"
      :files-affected="selectedRewindItem?.filesAffected"
      :files="selectedRewindItem?.files"
      :lines-changed="selectedRewindItem?.linesChanged"
      :skipped="selectedRewindItem?.skipped"
      :not-rewindable="selectedRewindItem?.notRewindable"
      :crosses-hand-off="selectedRewindItem?.crossesHandOff"
      :checkpoint-id="selectedRewindItem?.messageId"
      :design="designStore.design"
      :design-decisions-after="selectedRewindItem?.designDecisionsAfter"
      :loading-metadata="rewindMetadataLoading"
      @confirm="handleTypeSelected"
      @cancel="uiStore.cancelTypeSelection"
      @open-rewind-diff="(path: string) => {
        const userMessageId = selectedRewindItem?.messageId;
        if (userMessageId) {
          postMessage({ type: 'openRewindDiff', filePath: path, userMessageId });
        } else {
          postMessage({ type: 'openFile', filePath: path });
        }
      }"
    />

    <!-- Rewind Browser (pick which message to rewind to) -->
    <Transition
      name="t-overlay"
      appear
    >
      <RewindBrowser
        v-if="showRewindBrowser"
        :prompts="rewindHistoryItems"
        :restore-points="rewindRestorePoints"
        :is-loading="rewindHistoryLoading"
        @select="handleRewindBrowserSelect"
        @undo="handleUndoRewind"
        @close="uiStore.closeRewindBrowser"
      />
    </Transition>

    <!-- Compaction rewind confirmation (shared by the boundary card and the rewind picker) -->
    <CompactionRewindConfirm
      :open="pendingCompactionRewindId !== null"
      :design="designStore.design !== null"
      @confirm="confirmCompactionRewind"
      @cancel="cancelCompactionRewind"
    />

    <!-- Subagent Overlay (full-screen) -->
    <Transition
      name="t-overlay"
      appear
    >
      <SubagentOverlay
        v-if="expandedSubagent"
        :subagent="expandedSubagent"
        :streaming="expandedSubagent ? subagentStore.getSubagentStreaming(expandedSubagent.id) : undefined"
        @close="subagentStore.collapseSubagent"
        @open-log="handleOpenAgentLog"
      />
    </Transition>

    <!-- Tool Overlay (full-screen) — MCP tools and built-in tools use dedicated overlays -->
    <Transition
      name="t-overlay"
      appear
    >
      <McpToolOverlay
        v-if="expandedTool && isMcpToolName(expandedTool.name)"
        :tool="expandedTool"
        :owner="expandedToolOwner"
        @close="uiStore.collapseTool"
      />
      <ToolOverlay
        v-else-if="expandedTool"
        :tool="expandedTool"
        :owner="expandedToolOwner"
        @close="uiStore.collapseTool"
      />
    </Transition>

    <!-- Diff Overlay (full-screen) -->
    <Transition
      name="t-overlay"
      appear
    >
      <DiffOverlay
        v-if="expandedDiff"
        :diff="expandedDiff"
        @close="diffStore.collapseDiff"
      />
    </Transition>

    <!-- Monaco editor overlays (desktop) -->
    <EditorOverlayHost
      v-if="settingsStore.hostCapabilities.monaco && editorStore.hasOpenOverlay"
      @decide="(toolUseId: string, approved: boolean) => handlePermissionApproval(toolUseId, approved)"
    />

    <!-- Plan Approval Overlay (full-screen) -->
    <Transition
      name="t-overlay"
      appear
    >
      <PlanApprovalOverlay
        v-if="pendingPlanApproval && isPlanOverlayVisible"
        :request-id="`${pendingPlanApproval.toolUseId}:${pendingPlanApproval.planVersion ?? 0}`"
        :plan-content="pendingPlanApproval.planContent"
        :design-link="pendingPlanApproval.designLink"
        :design-links="pendingPlanApproval.designLinks"
        @approve="handlePlanApprove"
        @feedback="handlePlanFeedback"
        @dismiss="handlePlanDismiss"
      />
    </Transition>

    <!-- Plan View Overlay (read-only, full-screen) -->
    <Transition
      name="t-overlay"
      appear
    >
      <PlanViewOverlay
        v-if="viewingPlan"
        :plan-content="viewingPlan"
        @close="planViewStore.closePlanView"
      />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <BindPlanOverlay
        v-if="bindPlanStore.isOpen"
        @close="bindPlanStore.close()"
      />
    </Transition>

    <!-- Context Injection Overlay -->
    <Transition
      name="t-overlay"
      appear
    >
      <ContextInjectionOverlay
        v-if="contextInjectionStore.isOverlayOpen"
        @close="contextInjectionStore.closeOverlay()"
      />
    </Transition>

    <!-- Context Usage Overlay -->
    <Transition
      name="t-overlay"
      appear
    >
      <ContextUsageOverlay
        v-if="contextUsageStore.isOverlayOpen"
        @close="contextUsageStore.closeOverlay()"
      />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <SubscriptionUsageOverlay
        v-if="subscriptionUsageStore.isOverlayOpen"
        @close="subscriptionUsageStore.closeOverlay()"
      />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <UsageStatsOverlay
        v-if="usageStatsStore.isOverlayOpen"
        @close="usageStatsStore.closeOverlay()"
      />
    </Transition>

    <Transition
      name="t-overlay"
      appear
    >
      <ConsolidationOverlay
        v-if="consolidationStore.isOverlayOpen"
        @close="consolidationStore.closeOverlay()"
      />
    </Transition>

    <!-- Background Tasks Overlay -->
    <Transition
      name="t-overlay"
      appear
    >
      <BackgroundTasksOverlay
        v-if="backgroundTaskStore.isOverlayOpen"
        @close="backgroundTaskStore.closeOverlay()"
      />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <TeamOverlay v-if="teamStore.isOverlayOpen" />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <TeamAgentOverlay v-if="teamStore.isAgentOverlayOpen" />
    </Transition>

    <Transition
      name="t-overlay"
      appear
    >
      <CompassGraphOverlay v-if="compassStore.activePanel === 'graph'" />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <CompassSearchOverlay v-if="compassStore.activePanel === 'search'" />
    </Transition>
    <Transition
      name="t-overlay"
      appear
    >
      <CompassValidationOverlay v-if="compassStore.activePanel === 'validate'" />
    </Transition>

    <!-- Voice First-Run Modal (privacy disclosure) -->
    <Transition
      name="t-overlay"
      appear
    >
      <VoiceFirstRunModal
        v-if="voiceFirstRunRequired"
        :reason="voiceFirstRunRequired"
        @accept="handleVoiceFirstRunAccept"
        @cancel="handleVoiceFirstRunCancel"
      />
    </Transition>

    <!-- Voice Model Download Modal -->
    <Transition
      name="t-overlay"
      appear
    >
      <VoiceModelDownloadModal
        v-if="voiceShowModelDownload"
        :downloads="voiceModelDownload"
        @hide="voiceJarvisStore.hideModelDownload()"
        @cancel="handleVoiceDownloadCancel"
        @open-license="handleVoiceLicenseOpen"
      />
    </Transition>

    <!-- Voice Model Upgrade Modal -->
    <Transition
      name="t-overlay"
      appear
    >
      <VoiceModelUpgradeModal
        v-if="voicePendingUpgrades.length > 0 && !voiceHasActiveDownload"
        :upgrades="voicePendingUpgrades"
        @accept="handleVoiceUpgradeAccept"
        @dismiss="handleVoiceUpgradeDismiss"
        @open-license="handleVoiceLicenseOpen"
      />
    </Transition>

    <Transition
      name="t-overlay"
      appear
    >
      <PromptNavigator
        v-if="isNavigatorOpen"
        @edit-and-resend="handleEditAndResend"
        @rewind="handleNavigatorRewind"
      />
    </Transition>

    <!-- Btw Aside Overlay -->
    <Transition
      name="t-overlay"
      appear
    >
      <BtwAsideBubble
        v-if="btwStore.isOverlayOpen && btwStore.aside"
        :aside="btwStore.aside"
        @close="btwStore.closeOverlay()"
        @dismiss="
          () => {
            if (btwStore.aside?.isStreaming) postMessage({ type: 'cancelBtw', btwId: btwStore.aside.id });
            btwStore.dismissAside();
          }
        "
      />
    </Transition>
  </div>
</template>
