import { ref, computed, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import { NOTICE_DEFAULTS, type ExtensionSettings, type ModelInfo, type AccountInfo, type PermissionMode, type AutoCompactConfig, type CacheWarmingMode, type ContextWarningLevel, type PanelThinkingState, type MemoryJudge, type ClassifierProvider, type ClassifierCredential, type ClassifierModelInfo, type ImageGenerationSettings, type ProviderSignInState } from '@shared/types/settings';
import { renamedRuleNoticeKey, type McpConfigError, type McpRenamedToolRuleNotice, type McpServerStatusInfo, type McpToolExposureScope, type McpWriteErrorInfo } from '@shared/types/mcp';
import type { ToolGroup, ToolsSnapshot } from '@shared/types/tools';
import type { VoiceConfig, VoiceRuntimeStatus } from '@shared/types/voice';
import type { WorkspaceFolderInfo } from '@shared/types/workspace-folders';
import { VSCODE_HOST_CAPABILITIES, type ExtensionToWebviewMessage, type HostCapabilities, type SettingSource } from '@shared/types/messages';
import {
  DEFAULT_TTS_VOICE,
  DEFAULT_WAKE_SENSITIVITY,
  DEFAULT_END_OF_TURN_MS,
  DEFAULT_MAX_UTTERANCE_MS,
} from '@shared/types/voice';
import { DEFAULT_WAKE_PHRASE } from '@shared/wake-phrase';
import { DEFAULT_MODELS, DEFAULT_CACHE_WARMING, DEFAULT_SUBAGENT_CONCURRENCY, UPLOAD_FOLDER_MAX_ENTRIES, UPLOAD_FOLDER_MAX_SIZE } from '@shared/types/constants';
import { SIGN_IN_PROVIDER_IDS, type ProviderCredentialActive, type SignInProviderId } from '@shared/settings-sections';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import type { LocalizedText } from '@shared/localized-text';
import type { ForgeAccountsState, ForgeSignInState } from '@shared/forge/accounts';
import type { LlamaRouterState, UserModelsState } from '@shared/user-models';

/** A Tools switch: a group's master switch or one tool's. */
export type ToolSwitch = { readonly group: ToolGroup } | { readonly tool: string };

interface ToolSwitchHold {
  readonly target: ToolSwitch;
  readonly enabled: boolean;
}

function withSwitch(snapshot: ToolsSnapshot, { target, enabled }: ToolSwitchHold): ToolsSnapshot {
  return 'group' in target
    ? { ...snapshot, groups: snapshot.groups.map((entry) => (entry.group === target.group ? { ...entry, enabled } : entry)) }
    : { ...snapshot, tools: snapshot.tools.map((entry) => (entry.name === target.tool ? { ...entry, enabled } : entry)) };
}

/**
 * Placeholder held until the host's first `voiceConfigUpdate`. Mirrors the `damocles.voice.*`
 * defaults declared in package.json, so a read that lands before that message sees the setting the
 * user actually has rather than `undefined`.
 */
const INITIAL_VOICE_CONFIG: VoiceConfig = {
  provider: 'openai-whisper',
  language: 'en',
  mode: 'off',
  wakeWord: DEFAULT_WAKE_PHRASE,
  wakeWordSensitivity: DEFAULT_WAKE_SENSITIVITY,
  ttsEnabled: false,
  ttsVoice: DEFAULT_TTS_VOICE,
  localGpu: 'auto',
  endOfTurnSilenceMs: DEFAULT_END_OF_TURN_MS,
  maxUtteranceMs: DEFAULT_MAX_UTTERANCE_MS,
  autoSubmit: true,
  diagnostics: false,
};

const DEFAULT_AUTO_COMPACT: AutoCompactConfig = {
  enabled: false,
  triggerPercent: 80,
};

const DEFAULT_SETTINGS: ExtensionSettings = {
  maxBudgetUsd: null,
  taskBudget: null,
  permissionMode: 'default',
  defaultPermissionMode: 'default',
  autoCompact: DEFAULT_AUTO_COMPACT,
  subagentsMaxConcurrent: DEFAULT_SUBAGENT_CONCURRENCY,
  notices: { ...NOTICE_DEFAULTS },
  assetSourcePrecedence: 'claude',
  memoryAutoExtract: true,
  memoryProfile: true,
  memoryInjectRerank: false,
  browserHeadless: true,
  browserUploadFolderMaxEntries: UPLOAD_FOLDER_MAX_ENTRIES.default,
  browserUploadFolderMaxSize: UPLOAD_FOLDER_MAX_SIZE.default,
  cacheWarming: DEFAULT_CACHE_WARMING,
  dangerouslySkipPermissions: false,
  defaultDangerouslySkipPermissions: false,
  ideContextEnabled: true,
  pinnedHeaderHidden: false,
  checkpointRetentionDays: 30,
  team: { leadModel: '', leadEffort: null, implementorModel: '', implementorEffort: null, reviewerModel: '', reviewerEffort: null },
  background: { model: '', effort: null },
  judge: { choice: '', effort: null },
  explore: { model: '', effort: null },
};

export interface BudgetWarningState {
  currentSpend: number;
  limit: number;
  exceeded: boolean;
}

export interface ContextWarningState {
  level: ContextWarningLevel;
  autoCompactTriggered: boolean;
}

/**
 * Statuses that can only come from the live MCP client. Anything else is derived from config alone
 * and must not survive a config reload.
 */
const LIVE_MCP_STATUSES = new Set<McpServerStatusInfo["status"]>([
  "connected",
  "failed",
  "needs-auth",
  "pending",
]);

type OpenAIAuthStatusView = Extract<ExtensionToWebviewMessage, { type: "openaiAuthStatusChanged" }>["status"];

export type ClaudeAuthMode = Extract<ExtensionToWebviewMessage, { type: "claudeAuthStatusChanged" }>["mode"];

export type KeyProviderStatus = Omit<Extract<ExtensionToWebviewMessage, { type: "providerAuthStatusChanged" }>, "type" | "provider">;

/** A provider holds a status only once core sent it; until then it is unknown, never signed out. */
export type KeyProviderStatuses = Partial<Record<string, KeyProviderStatus>>;

/** A provider without an entry runs no sign-in flow. */
export type ProviderSignInStates = Record<SignInProviderId, ProviderSignInState> & Partial<Record<string, ProviderSignInState>>;

function idleProviderSignIns(): ProviderSignInStates {
  return Object.assign(Object.create(null), Object.fromEntries(SIGN_IN_PROVIDER_IDS.map((provider) => [provider, { phase: "idle" }]))) as ProviderSignInStates;
}

// Provider ids come from core, a remote one's included: in a record without a prototype `__proto__` or `constructor` is a key like any other.
function withEntry<R extends Partial<Record<string, unknown>>>(record: R, key: string, value: R[string]): R {
  return Object.assign(Object.create(null) as R, record, { [key]: value });
}

export const useSettingsStore = defineStore('settings', () => {
  const { postMessage } = usePlatformBridge();
  const currentSettings = ref<ExtensionSettings>({ ...DEFAULT_SETTINGS });
  const baseAvailableModels = ref<ModelInfo[]>([]);

  const availableModels = computed<ModelInfo[]>(() => {
    return baseAvailableModels.value.length > 0 ? baseAvailableModels.value : DEFAULT_MODELS;
  });
  /** Core's `userModelsState`; null until it arrives, which the Models & accounts list and its forms wait for. */
  const userModels = shallowRef<UserModelsState | null>(null);
  /** Core's `llamaRouterState` of each llama.cpp router a page watched, by provider id. */
  const llamaRouters = shallowRef<Readonly<Record<string, LlamaRouterState>>>({});
  const accountInfo = ref<AccountInfo | null>(null);
  /** The user closed the allowance notice; it shows again once the account state stops reporting it and reports it anew. */
  const allowanceNoticeDismissed = ref(false);
  const showAllowanceNotice = computed(() => accountInfo.value?.allowanceUnavailable === true && !allowanceNoticeDismissed.value);
  const mcpServers = ref<McpServerStatusInfo[]>([]);
  /** Live `damocles.mcp.enabled` — the MCP-panel master switch. */
  const mcpEnabled = ref<boolean>(true);
  /** MCP config files that exist but do not parse, so their servers are missing from the list. */
  const mcpConfigErrors = ref<McpConfigError[]>([]);
  /** True when `<ws>/.damocles/mcp.local.json` exists and git does not ignore it. */
  const mcpLocalUnignored = ref<boolean>(false);
  /** The settings scopes a per-tool MCP exposure can be saved to in this panel's folder, lowest first. */
  const mcpToolExposureScopes = ref<McpToolExposureScope[]>(["user"]);
  /** Rules in files Damocles must not rewrite that still name renamed MCP tools. The host sends each once. */
  const mcpRenamedToolRules = ref<McpRenamedToolRuleNotice[]>([]);
  /**
   * Counts applied `mcpConfigUpdate` payloads. `mcpReloadConfig` carries no requestId and the reply
   * usually renders identically to what is on screen, so this counter is what tells the panel a
   * reload it asked for came back.
   */
  const mcpConfigRevision = ref<number>(0);
  /** The requestId of the MCP write awaiting acknowledgement, or null. */
  const mcpWriteRequestId = ref<string | null>(null);
  const mcpWriteError = ref<McpWriteErrorInfo | null>(null);
  // the Tools status core last posted, with each saved switch's value until the next one
  const publishedTools = ref<ToolsSnapshot>({ groups: [], tools: [] });
  // the Tools switches whose write is in flight, oldest first: a toolStatus meanwhile never shows a switch off its own value
  const toolSwitchHolds = shallowRef<readonly ToolSwitchHold[]>([]);
  const toolsSnapshot = computed<ToolsSnapshot>(() => toolSwitchHolds.value.reduce(withSwitch, publishedTools.value));
  // the pin as core last posted it, which a failed pin write shows again
  const publishedPinnedHeaderHidden = ref<boolean>(DEFAULT_SETTINGS.pinnedHeaderHidden);
  /** Whether the workspace is trusted — when false, project-scope subagents/skills are disabled (US-022). */
  const projectTrusted = ref<boolean>(true);
  const hostCapabilities = ref<HostCapabilities>({ ...VSCODE_HOST_CAPABILITIES });
  // damocles.* key -> the .damocles file supplying its effective value; empty unless hostCapabilities.settingsSources.
  const settingSources = ref<Record<string, SettingSource>>({});
  // False in an untrusted folder, whose Workspace section core refuses to write.
  const workspaceWritable = ref<boolean>(true);
  // The keys a desktop settings tab may write, which core names for a view attached with a scope; undefined: every key.
  const writableKeys = ref<ReadonlySet<string> | undefined>(undefined);
  const voiceControlsAvailable = computed(() => hostCapabilities.value.voice || hostCapabilities.value.hostSpeechExtensions);
  const budgetWarning = ref<BudgetWarningState | null>(null);
  const contextWarning = ref<ContextWarningState | null>(null);
  const activeModel = ref<string>("");
  const defaultModel = ref<string>("");
  const panelThinking = ref<PanelThinkingState | null>(null);
  const panelThinkingModel = ref<string>("");
  const defaultThinking = ref<PanelThinkingState | null>(null);
  const defaultThinkingModel = ref<string>("");
  const voiceConfig = ref<VoiceConfig>({ ...INITIAL_VOICE_CONFIG });
  const voiceHasApiKey = ref(false);
  const voiceRuntimeStatus = ref<VoiceRuntimeStatus>({ kind: 'not-needed' });
  // Each account status is null (or, for a key provider, absent) until core publishes it: unknown, never signed out.
  const openaiAuthStatus = ref<OpenAIAuthStatusView | null>(null);
  const openaiPreferApiKey = ref(false);
  // Undefined when core cannot tell, as a daemon's core reports it.
  const openaiActive = ref<ProviderCredentialActive | undefined>(undefined);
  const openaiChatGPTAuthInFlight = ref(false);
  const openaiChatGPTAuthError = ref<LocalizedText | null>(null);
  const claudeAuthMode = ref<ClaudeAuthMode | null>(null);
  const claudeAuthBusy = ref(false);
  const claudeAuthError = ref<LocalizedText | null>(null);
  const claudeSignInWaiting = ref(false);
  const keyProviderStatus = ref<KeyProviderStatuses>(Object.create(null));
  const providerSignInState = ref(idleProviderSignIns());
  // Null until core's first forgeAccountsChanged, while Git hosting shows its loading skeleton.
  const forgeAccounts = shallowRef<ForgeAccountsState | null>(null);
  // Per server id; a server without an entry has no flow running.
  const forgeSignIns = shallowRef<Readonly<Record<string, ForgeSignInState>>>({});
  const memoryJudge = ref<MemoryJudge | null>(null);
  // Null until the host's first `memoryJudgeStatus`.
  const classifierCredentials = ref<Record<ClassifierProvider, ClassifierCredential> | null>(null);
  const classifierModels = ref<ClassifierModelInfo[]>([]);
  // Null until the host's first `imageGenerationSettings`, which waits for the pi runtime.
  const imageGeneration = ref<ImageGenerationSettings | null>(null);
  const workspaceFolders = ref<WorkspaceFolderInfo[]>([]);
  const panelWorkspaceFolderKey = ref<string>("");
  const defaultWorkspaceFolderKey = ref<string>("");
  const isMultiRoot = computed(() => workspaceFolders.value.length >= 2);
  // The extension answers every setPanelWorkspaceFolder with a workspaceFolderUpdate, which clears this.
  const workspaceFolderSwitchPending = ref(false);

  function updateSettings(settings: ExtensionSettings, sources?: Record<string, SettingSource>) {
    currentSettings.value = settings;
    publishedPinnedHeaderHidden.value = settings.pinnedHeaderHidden;
    settingSources.value = sources ?? {};
  }

  function setWritableKeys(keys: readonly string[] | undefined) {
    writableKeys.value = keys === undefined ? undefined : new Set(keys);
  }

  function setWorkspaceWritable(writable: boolean) {
    workspaceWritable.value = writable;
  }

  function setHostCapabilities(capabilities: HostCapabilities) {
    hostCapabilities.value = capabilities;
  }

  function setPermissionMode(mode: PermissionMode) {
    currentSettings.value.permissionMode = mode;
  }

  function setPinnedHeaderHidden(hidden: boolean) {
    currentSettings.value.pinnedHeaderHidden = hidden;
  }

  function restorePinnedHeaderHidden() {
    currentSettings.value.pinnedHeaderHidden = publishedPinnedHeaderHidden.value;
  }

  function setPanelThinking(state: PanelThinkingState, model: string) {
    panelThinking.value = state;
    panelThinkingModel.value = model;
  }

  function setDefaultThinking(state: PanelThinkingState, model: string) {
    defaultThinking.value = state;
    defaultThinkingModel.value = model;
  }

  function setBudgetLimit(budgetUsd: number | null) {
    currentSettings.value.maxBudgetUsd = budgetUsd;
  }

  function setTaskBudget(budget: number | null) {
    currentSettings.value.taskBudget = budget;
  }

  function setDefaultPermissionMode(mode: PermissionMode) {
    currentSettings.value.defaultPermissionMode = mode;
  }

  function setDangerouslySkipPermissions(enabled: boolean) {
    currentSettings.value.dangerouslySkipPermissions = enabled;
  }

  function setDefaultDangerouslySkipPermissions(enabled: boolean) {
    currentSettings.value.defaultDangerouslySkipPermissions = enabled;
  }

  function setIdeContextEnabledDefault(enabled: boolean) {
    currentSettings.value.ideContextEnabled = enabled;
  }

  function setAvailableModels(models: ModelInfo[]) {
    baseAvailableModels.value = models;
  }

  function setUserModels(state: UserModelsState) {
    userModels.value = state;
    const listed = new Set(state.providers.map((provider) => provider.id));
    if (Object.keys(llamaRouters.value).some((id) => !listed.has(id))) {
      llamaRouters.value = Object.fromEntries(Object.entries(llamaRouters.value).filter(([id]) => listed.has(id)));
    }
  }

  function setLlamaRouterState(state: LlamaRouterState) {
    llamaRouters.value = { ...llamaRouters.value, [state.providerId]: state };
  }

  // buildAccountInfo returns a whole snapshot, so it replaces the previous one rather than merging into it.
  function setAccountInfo(info: AccountInfo | null) {
    accountInfo.value = info;
    if (info?.allowanceUnavailable !== true) allowanceNoticeDismissed.value = false;
  }

  function dismissAllowanceNotice() {
    allowanceNoticeDismissed.value = true;
  }

  function setMcpServers(servers: McpServerStatusInfo[]) {
    mcpServers.value = servers;
  }

  /**
   * Apply a config-only server list (`mcpConfigUpdate`), which describes every enabled server as
   * `idle` because it is built without consulting the live client. Observed runtime state is carried
   * over so a config reload does not blank every server's connection until the next `mcpServerStatus`.
   *
   * The new payload is the base and only the RUNTIME fields below are carried over. Spreading the old
   * entry underneath cannot express "this field is now gone" — every config field is optional — which
   * matters most for `editableConfig`: the extension withholds it precisely so Edit stops being
   * offered, and a resurrected copy reopens the "Edit destroys what it cannot show" hole.
   */
  function reconcileMcpServers(servers: McpServerStatusInfo[]) {
    const previous = new Map(mcpServers.value.map(s => [s.name, s]));
    mcpServers.value = servers.map(server => {
      const prior = previous.get(server.name);
      if (!prior || server.status !== "idle" || !LIVE_MCP_STATUSES.has(prior.status)) return server;
      const merged: McpServerStatusInfo = { ...server, status: prior.status };
      if (prior.tools !== undefined) merged.tools = prior.tools;
      if (prior.hasResources !== undefined) merged.hasResources = prior.hasResources;
      if (prior.resourceExposure !== undefined) merged.resourceExposure = prior.resourceExposure;
      if (prior.resourceExposureSource !== undefined) merged.resourceExposureSource = prior.resourceExposureSource;
      if (prior.configResourceExposure !== undefined) merged.configResourceExposure = prior.configResourceExposure;
      if (prior.serverInfo !== undefined) merged.serverInfo = prior.serverInfo;
      if (prior.error !== undefined) merged.error = prior.error;
      // `supportsOAuth` is deliberately NOT carried. It is runtime-derived, and a server just edited
      // from remote to stdio would keep offering Re-authenticate — an action that cannot work. Losing
      // the affordance for the moment before the next status message costs nothing by comparison.
      return merged;
    });
    mcpConfigRevision.value += 1;
  }

  function setMcpConfigErrors(errors: McpConfigError[]) {
    mcpConfigErrors.value = errors;
  }

  function setMcpLocalUnignored(unignored: boolean) {
    mcpLocalUnignored.value = unignored;
  }

  function setMcpToolExposureScopes(scopes: McpToolExposureScope[]) {
    mcpToolExposureScopes.value = scopes;
  }

  /**
   * Later notices for a location already on screen join its list, so one file or setting never shows twice; a
   * later replacement for a listed rule takes its place, since core remembers it as shown.
   */
  function addMcpRenamedToolRules(notices: McpRenamedToolRuleNotice[]) {
    const merged = mcpRenamedToolRules.value.map((notice) => ({ ...notice, rules: [...notice.rules] }));
    for (const notice of notices) {
      const existing = merged.find((entry) => renamedRuleNoticeKey(entry) === renamedRuleNoticeKey(notice));
      if (!existing) {
        merged.push({ ...notice, rules: [...notice.rules] });
        continue;
      }
      for (const rule of notice.rules) {
        const listed = existing.rules.findIndex((known) => known.old === rule.old);
        if (listed < 0) existing.rules.push(rule);
        else existing.rules[listed] = rule;
      }
    }
    mcpRenamedToolRules.value = merged;
  }

  function dismissMcpRenamedToolRules() {
    mcpRenamedToolRules.value = [];
  }

  /** A write has been sent; the form stays open and disabled until `settleMcpWrite` matches it. */
  function beginMcpWrite(requestId: string) {
    mcpWriteRequestId.value = requestId;
    mcpWriteError.value = null;
  }

  /**
   * Apply an acknowledgement. A stale one is ignored: only the request currently in flight may
   * settle it, or a late reply to an abandoned attempt would close a form the user has reopened.
   */
  function settleMcpWrite(requestId: string, error: McpWriteErrorInfo | null) {
    if (mcpWriteRequestId.value !== requestId) return;
    mcpWriteRequestId.value = null;
    mcpWriteError.value = error;
  }

  function setMcpEnabled(enabled: boolean) {
    mcpEnabled.value = enabled;
  }

  function updateMcpServerStatuses(sdkStatuses: { name: string; status: string }[]) {
    const statusMap = new Map(sdkStatuses.map(s => [s.name, s.status]));
    mcpServers.value = mcpServers.value.map(server => ({
      ...server,
      status: server.enabled
        ? (statusMap.get(server.name) as McpServerStatusInfo["status"]) || server.status
        : "disabled",
    }));
  }

  function setToolsSnapshot(snapshot: ToolsSnapshot) {
    publishedTools.value = snapshot;
  }

  /** Shows `enabled` on the switch until the returned settle runs with the host's answer; a saved value stays until the next toolStatus. */
  function holdToolSwitch(target: ToolSwitch, enabled: boolean): (saved: boolean) => void {
    const hold: ToolSwitchHold = { target, enabled };
    toolSwitchHolds.value = [...toolSwitchHolds.value, hold];
    return (saved) => {
      if (!toolSwitchHolds.value.includes(hold)) return;
      toolSwitchHolds.value = toolSwitchHolds.value.filter((entry) => entry !== hold);
      if (saved) publishedTools.value = withSwitch(publishedTools.value, hold);
    };
  }

  function setProjectTrusted(trusted: boolean) {
    projectTrusted.value = trusted;
  }

  function setBudgetWarning(currentSpend: number, limit: number, exceeded: boolean) {
    budgetWarning.value = { currentSpend, limit, exceeded };
  }

  function dismissBudgetWarning() {
    budgetWarning.value = null;
  }

  function setContextWarning(level: ContextWarningLevel) {
    if (level === 'none') {
      contextWarning.value = null;
    } else {
      contextWarning.value = {
        level,
        autoCompactTriggered: contextWarning.value?.autoCompactTriggered ?? false,
      };
    }
  }

  function setAutoCompactTriggered() {
    if (contextWarning.value) {
      contextWarning.value = { ...contextWarning.value, autoCompactTriggered: true };
    }
  }

  function clearAutoCompactTriggered() {
    if (contextWarning.value) {
      contextWarning.value = { ...contextWarning.value, autoCompactTriggered: false };
    }
  }

  function dismissContextWarning() {
    contextWarning.value = null;
  }

  function updateAutoCompactConfig(config: AutoCompactConfig) {
    currentSettings.value.autoCompact = config;
  }

  function setCacheWarmingMode(mode: CacheWarmingMode) {
    currentSettings.value.cacheWarming = mode;
  }

  function setTeamSettings(team: ExtensionSettings['team']) {
    currentSettings.value.team = team;
  }

  function setBackgroundSettings(background: ExtensionSettings['background']) {
    currentSettings.value.background = background;
  }

  function setJudgeSettings(judge: ExtensionSettings['judge']) {
    currentSettings.value.judge = judge;
  }

  function setCheckpointRetentionDays(days: number) {
    currentSettings.value.checkpointRetentionDays = days;
  }

  function setSetting<K extends keyof ExtensionSettings>(key: K, value: ExtensionSettings[K]) {
    currentSettings.value[key] = value;
  }

  function setModelState(active: string, newDefault: string) {
    activeModel.value = active;
    defaultModel.value = newDefault;
  }

  function setVoiceConfig(config: VoiceConfig, hasApiKey: boolean) {
    voiceConfig.value = config;
    voiceHasApiKey.value = hasApiKey;
  }

  function setVoiceRuntimeStatus(status: VoiceRuntimeStatus) {
    voiceRuntimeStatus.value = status;
  }

  function setExploreSettings(explore: ExtensionSettings['explore']) {
    currentSettings.value.explore = explore;
  }

  function setOpenAIAuthStatus(status: OpenAIAuthStatusView, preferApiKey: boolean, active?: ProviderCredentialActive) {
    openaiAuthStatus.value = status;
    openaiPreferApiKey.value = preferApiKey;
    openaiActive.value = active;
  }

  function setChatGPTAuthInFlight(value: boolean) {
    openaiChatGPTAuthInFlight.value = value;
    if (value) openaiChatGPTAuthError.value = null;
  }

  function setChatGPTAuthError(error: LocalizedText | null) {
    openaiChatGPTAuthError.value = error;
  }

  function setClaudeAuthMode(mode: ClaudeAuthMode) {
    claudeAuthMode.value = mode;
  }

  function setClaudeAuthBusy(value: boolean) {
    claudeAuthBusy.value = value;
    if (value) claudeAuthError.value = null;
  }

  function setClaudeAuthError(error: LocalizedText | null) {
    claudeAuthError.value = error;
  }

  function setClaudeSignInWaiting(value: boolean) {
    claudeSignInWaiting.value = value;
  }

  function setKeyProviderStatus(provider: string, status: KeyProviderStatus) {
    keyProviderStatus.value = withEntry(keyProviderStatus.value, provider, status);
  }

  function setProviderSignInState(provider: string, state: ProviderSignInState) {
    providerSignInState.value = withEntry(providerSignInState.value, provider, state);
  }

  function setForgeAccounts(state: ForgeAccountsState) {
    forgeAccounts.value = state;
  }

  function setForgeSignInState(serverId: string, state: ForgeSignInState) {
    forgeSignIns.value = { ...forgeSignIns.value, [serverId]: state };
  }

  function setMemoryJudgeStatus(judge: MemoryJudge, credentials: Record<ClassifierProvider, ClassifierCredential>, models: ClassifierModelInfo[]) {
    memoryJudge.value = judge;
    classifierCredentials.value = credentials;
    classifierModels.value = models;
  }

  function setImageGeneration(settings: ImageGenerationSettings) {
    imageGeneration.value = settings;
  }

  function setWorkspaceFolders(folders: WorkspaceFolderInfo[], panelFolderKey: string, defaultFolderKey: string) {
    workspaceFolders.value = folders;
    panelWorkspaceFolderKey.value = panelFolderKey;
    defaultWorkspaceFolderKey.value = defaultFolderKey;
    workspaceFolderSwitchPending.value = false;
  }

  function requestPanelWorkspaceFolder(folderKey: string) {
    if (workspaceFolderSwitchPending.value || folderKey === panelWorkspaceFolderKey.value) return;
    workspaceFolderSwitchPending.value = true;
    postMessage({ type: 'setPanelWorkspaceFolder', folderKey });
  }

  function $reset() {
    currentSettings.value = { ...DEFAULT_SETTINGS };
    settingSources.value = {};
    workspaceWritable.value = true;
    writableKeys.value = undefined;
    baseAvailableModels.value = [];
    userModels.value = null;
    llamaRouters.value = {};
    accountInfo.value = null;
    allowanceNoticeDismissed.value = false;
    mcpServers.value = [];
    mcpEnabled.value = true;
    mcpConfigErrors.value = [];
    mcpLocalUnignored.value = false;
    mcpToolExposureScopes.value = ["user"];
    mcpRenamedToolRules.value = [];
    mcpConfigRevision.value = 0;
    mcpWriteRequestId.value = null;
    mcpWriteError.value = null;
    publishedTools.value = { groups: [], tools: [] };
    toolSwitchHolds.value = [];
    publishedPinnedHeaderHidden.value = DEFAULT_SETTINGS.pinnedHeaderHidden;
    budgetWarning.value = null;
    contextWarning.value = null;
    activeModel.value = "";
    defaultModel.value = "";
    panelThinking.value = null;
    panelThinkingModel.value = "";
    defaultThinking.value = null;
    defaultThinkingModel.value = "";
    voiceConfig.value = { ...INITIAL_VOICE_CONFIG };
    voiceHasApiKey.value = false;
    voiceRuntimeStatus.value = { kind: 'not-needed' };
    openaiAuthStatus.value = null;
    openaiPreferApiKey.value = false;
    openaiActive.value = undefined;
    openaiChatGPTAuthInFlight.value = false;
    openaiChatGPTAuthError.value = null;
    claudeAuthMode.value = null;
    claudeAuthBusy.value = false;
    claudeAuthError.value = null;
    claudeSignInWaiting.value = false;
    keyProviderStatus.value = Object.create(null);
    providerSignInState.value = idleProviderSignIns();
    forgeAccounts.value = null;
    forgeSignIns.value = {};
    memoryJudge.value = null;
    classifierCredentials.value = null;
    classifierModels.value = [];
    imageGeneration.value = null;
    workspaceFolders.value = [];
    panelWorkspaceFolderKey.value = "";
    defaultWorkspaceFolderKey.value = "";
    workspaceFolderSwitchPending.value = false;
  }

  return {
    currentSettings,
    availableModels,
    userModels,
    setUserModels,
    llamaRouters,
    setLlamaRouterState,
    accountInfo,
    showAllowanceNotice,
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
    projectTrusted,
    hostCapabilities,
    settingSources,
    workspaceWritable,
    setWorkspaceWritable,
    writableKeys,
    setWritableKeys,
    voiceControlsAvailable,
    setHostCapabilities,
    budgetWarning,
    contextWarning,
    activeModel,
    defaultModel,
    panelThinking,
    panelThinkingModel,
    defaultThinking,
    defaultThinkingModel,
    updateSettings,
    setPermissionMode,
    setPinnedHeaderHidden,
    restorePinnedHeaderHidden,
    setPanelThinking,
    setDefaultThinking,
    setBudgetLimit,
    setTaskBudget,
    setDefaultPermissionMode,
    setDangerouslySkipPermissions,
    setDefaultDangerouslySkipPermissions,
    setIdeContextEnabledDefault,
    setAvailableModels,
    setAccountInfo,
    dismissAllowanceNotice,
    setMcpServers,
    reconcileMcpServers,
    setMcpConfigErrors,
    setMcpLocalUnignored,
    setMcpToolExposureScopes,
    addMcpRenamedToolRules,
    dismissMcpRenamedToolRules,
    beginMcpWrite,
    settleMcpWrite,
    setMcpEnabled,
    updateMcpServerStatuses,
    setToolsSnapshot,
    holdToolSwitch,
    setProjectTrusted,
    setBudgetWarning,
    dismissBudgetWarning,
    setContextWarning,
    setAutoCompactTriggered,
    clearAutoCompactTriggered,
    dismissContextWarning,
    updateAutoCompactConfig,
    setCacheWarmingMode,
    setCheckpointRetentionDays,
    setSetting,
    setTeamSettings,
    setBackgroundSettings,
    setJudgeSettings,
    setModelState,
    voiceConfig,
    voiceHasApiKey,
    setVoiceConfig,
    voiceRuntimeStatus,
    setVoiceRuntimeStatus,
    setExploreSettings,
    openaiAuthStatus,
    openaiPreferApiKey,
    openaiActive,
    openaiChatGPTAuthInFlight,
    openaiChatGPTAuthError,
    claudeAuthMode,
    claudeAuthBusy,
    claudeAuthError,
    claudeSignInWaiting,
    keyProviderStatus,
    setKeyProviderStatus,
    providerSignInState,
    setProviderSignInState,
    forgeAccounts,
    setForgeAccounts,
    forgeSignIns,
    setForgeSignInState,
    memoryJudge,
    classifierCredentials,
    classifierModels,
    setMemoryJudgeStatus,
    imageGeneration,
    setImageGeneration,
    setOpenAIAuthStatus,
    setChatGPTAuthInFlight,
    setChatGPTAuthError,
    setClaudeAuthMode,
    setClaudeAuthBusy,
    setClaudeAuthError,
    setClaudeSignInWaiting,
    workspaceFolders,
    panelWorkspaceFolderKey,
    defaultWorkspaceFolderKey,
    isMultiRoot,
    workspaceFolderSwitchPending,
    setWorkspaceFolders,
    requestPanelWorkspaceFolder,
    $reset,
  };
});
