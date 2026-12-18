import { parseLocalizedText } from './localized-text';

// A path to a LocalizedText inside a value: `.field`, `[]` for each item of an array, and `[key="value"]` for the union
// member whose key holds that value. localized-text-contract.test.ts derives every table of them from the types.
type Step = { readonly field: string } | { readonly each: true } | { readonly key: string; readonly value: string };

const STEP = /\.([A-Za-z_$][\w$]*)|(\[\])|\[(\w+)="([^"]*)"\]/y;
const compiled = new Map<string, readonly Step[]>();

function stepsOf(path: string): readonly Step[] {
  const known = compiled.get(path);
  if (known) return known;
  const steps: Step[] = [];
  STEP.lastIndex = 0;
  while (STEP.lastIndex < path.length) {
    const match = STEP.exec(path);
    if (!match) throw new Error(`Not a LocalizedText path: ${path}`);
    steps.push(match[1] !== undefined ? { field: match[1] } : match[2] !== undefined ? { each: true } : { key: match[3]!, value: match[4]! });
  }
  compiled.set(path, steps);
  return steps;
}

// Only the text is checked: a path through a value of another shape (another member of a union) does not apply.
function holds(value: unknown, steps: readonly Step[], at: number, maxChars: number): boolean {
  if (at === steps.length) return value === undefined || parseLocalizedText(value, maxChars) !== undefined;
  if (typeof value !== 'object' || value === null) return true;
  const step = steps[at]!;
  if ('each' in step) return !Array.isArray(value) || value.every((item) => holds(item, steps, at + 1, maxChars));
  const fields = value as Record<string, unknown>;
  if ('key' in step) return fields[step.key] !== step.value || holds(value, steps, at + 1, maxChars);
  return holds(Object.hasOwn(fields, step.field) ? fields[step.field] : undefined, steps, at + 1, maxChars);
}

/** The first of `paths` at which `value` holds something other than LocalizedText (parseLocalizedText), else undefined. */
export function malformedLocalizedText(value: unknown, paths: readonly string[], maxChars: number): string | undefined {
  return paths.find((path) => !holds(value, stepsOf(path), 0, maxChars));
}

/** Where each ExtensionToWebviewMessage carries LocalizedText, by its type. */
export const WEBVIEW_LOCALIZED_TEXT: Readonly<Record<string, readonly string[]>> = {
  assistantReplay: ['.tools[].agentMessages[].error', '.tools[].metadata.refusal', '.tools[].metadata.widthChecks.skipped', '.tools[].metadata.damoclesControlFileBlock.reason'],
  btwError: ['.message'],
  cacheWarmingNotice: ['.note'],
  claudeAuthError: ['.error'],
  clearOpenAIApiKeyAck: ['.error'],
  clearProviderApiKeyAck: ['.error'],
  designPreviewImage: ['.error'],
  designJourneyReplayed: ['.error'],
  editorShowDiff: ['.title'],
  error: ['.message'],
  errorReplay: ['.content'],
  forgeAccountActionResult: ['.message'],
  forgeAccountsChanged: ['.state.error.message', '.state.notices[].message', '.state.servers[].routes.browser.reason', '.state.servers[].routes.device.reason', '.state.servers[].routes.token.reason'],
  forgeServerFormResult: ['.message'],
  forgeSignInState: ['.state[phase="idle"].error.message'],
  mcpConfigUpdate: ['.servers[].error'],
  mcpRenamedToolRules: ['.notices[].displayPath'],
  mcpResourceAttached: ['.refused'],
  mcpResourceChildren: ['.error'],
  mcpResources: ['.error'],
  mcpResourceTemplates: ['.error'],
  mcpServerStatus: ['.servers[].error'],
  memoryError: ['.message'],
  notification: ['.message'],
  openaiChatGPTAuthFailed: ['.error'],
  profileSectionError: ['.message'],
  promptReturned: ['.detail'],
  providerSignInState: ['.state[phase="idle"].error.message'],
  requestPermission: ['.title', '.subtitle', '.facts[].label', '.facts[].note', '.content.label', '.alwaysAllowLabel', '.approvedStatus', '.controlFile.reason'],
  requestThemeInstall: ['.preview.warnings[]'],
  rewindError: ['.message'],
  setOpenAIApiKeyAck: ['.error', '.warning'],
  setOpenAIPreferApiKeyAck: ['.error'],
  setProviderApiKeyAck: ['.error'],
  setProviderPreferApiKeyAck: ['.error'],
  settingWriteResult: ['.error'],
  signInRequest: ['.reason'],
  subagentMessagesUpdate: ['.messages[].error'],
  subscriptionUsage: ['.data.claude.error', '.data.claude.profileError', '.data.gpt.error', '.data.gpt.profileError'],
  teamAgentDataLoaded: ['.messages[].error'],
  teamAgentToolMetadata: ['.metadata.refusal', '.metadata.widthChecks.skipped', '.metadata.damoclesControlFileBlock.reason'],
  themeInstallUpdated: ['.preview.warnings[]'],
  thinkingDroppedNotice: ['.reasons[].text'],
  toolMetadata: ['.metadata.refusal', '.metadata.widthChecks.skipped', '.metadata.damoclesControlFileBlock.reason'],
  transcriptionError: ['.message'],
  usageStats: ['.error'],
  userMemoryError: ['.message'],
  userProfileSectionError: ['.message'],
  voiceModelDownloadProgress: ['.message'],
  voiceRuntimeStatus: ['.status[kind="failed"].message', '.status[kind="needs-install"].message', '.status[kind="unsupported"].message'],
  voiceSidecarStatus: ['.message'],
  worktreeState: ['.error'],
  userModelsState: [
    '.state.providers[].origin.label',
    '.state.providers[].status.text',
    '.state.providers[].meta',
    '.state.providers[].locationChip.text',
    '.state.providers[].locationChip.tooltip',
    '.state.providers[].error.message',
    '.state.providers[].notPickableReason',
    '.state.fileError.message',
    '.state.fileError.detail',
    '.state.locationReset.notice',
    '.state.builtins[].credential',
    '.state.piProviders[].meta',
    '.state.piProvidersError',
    '.state.extensionProviders[].badge',
    '.state.extensionProviders[].badgeTooltip',
    '.state.extensionProviders[].status',
    '.state.extensionProviders[].meta',
    '.state.providers[].reason.text',
    '.state.builtins[].hostReason.text',
    '.state.builtins[].hostReason.action',
    '.state.locations.unavailable',
    '.state.chat.note',
    '.state.chat.reach.direct',
    '.state.chat.reach.directLoopback',
    '.state.chat.reach.thisComputer',
    '.state.chat.reach.hosts[].text',
  ],
  addUserModelToHostResult: ['.error'],
  providerAuthStatusChanged: ['.externalText'],
  providerCatalog: ['.result.error'],
  setShownProviderModelsAck: ['.error', '.saved'],
  saveUserModelProviderAck: ['.errors[].message', '.saved'],
  deleteUserModelProviderAck: ['.errors[].message'],
  saveUserModelsTextAck: ['.errors[].message', '.saved'],
  userModelsText: ['.error'],
  terminalAttachmentsUpdate: ['.refused[].reason'],
  userModelsTextCheck: ['.problems[].message'],
  exportUserModelsResult: ['.outcome[kind="failed"].message'],
  importUserModelsPreviewResult: ['.outcome[kind="invalid"].reason'],
  importUserModelsAck: ['.errors[].message'],
  changeBuiltinModelsAck: ['.errors[].message', '.saved'],
  userModelProbeResult: [
    '.result.outcome[kind="connected"].message',
    '.result.outcome[kind="refused"].message',
    '.result.outcome[kind="timedOut"].message',
    '.result.outcome[kind="redirects"].message',
    '.result.outcome[kind="keyRejected"].message',
    '.result.outcome[kind="wrongApi"].message',
    '.result.outcome[kind="models"].message',
    '.result.outcome[kind="failed"].message',
  ],
  availableModels: ['.models[].routerState.detail', '.models[].routerState.tooltip', '.models[].reach', '.models[].reachChip', '.models[].unavailable.text'],
  llamaRouterState: [
    '.state.summary.text',
    '.state.modelsMeta',
    '.state.error',
    '.state.actionError',
    '.state.models[].meta',
    '.state.models[].stateText',
    '.state.models[].stateTooltip',
    '.state.models[].unloadFirst.title',
    '.state.models[].unloadFirst.body',
    '.state.downloads[].text',
    '.state.search[status="done"].results[].meta',
    '.state.search[status="done"].results[].files[].label',
    '.state.search[status="done"].results[].files[].meta',
    '.state.search[status="done"].results[].gated.title',
    '.state.search[status="done"].results[].gated.body',
    '.state.search[status="done"].empty',
    '.state.search[status="failed"].message',
    '.state.downloadNote',
  ],
};

/** The first path at which a message core posts to a view holds something other than LocalizedText, else undefined. */
export function malformedWebviewText(message: unknown): string | undefined {
  const type = typeof message === 'object' && message !== null ? (message as { readonly type?: unknown }).type : undefined;
  if (typeof type !== 'string' || !Object.hasOwn(WEBVIEW_LOCALIZED_TEXT, type)) return undefined;
  // a view's post has no bound of its own below the relay's, so only the shape is checked
  return malformedLocalizedText(message, WEBVIEW_LOCALIZED_TEXT[type]!, Number.POSITIVE_INFINITY);
}
