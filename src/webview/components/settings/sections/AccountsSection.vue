<script setup lang="ts">
import { computed, effectScope, nextTick, onMounted, onScopeDispose, onUnmounted, ref, watch, type EffectScope } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { CircleAlert, CircleArrowUp, CircleCheck, CloudOff, Download, Ellipsis, FileJson, KeyRound, LoaderCircle, Plus, Cpu, RefreshCw, TriangleAlert, Unplug, Upload } from 'lucide-vue-next';
import { ACCOUNT_PROVIDER_IDS, isKeyProviderId, type AccountProviderId, type SettingsAccountId } from '@shared/settings-sections';
import { classifierChoice, forcedClassifierOf } from '@shared/memory-judge';
import type { ClassifierModelRef } from '@shared/types/settings';
import { isModelVendor, modelVendor, MODEL_PICKER_SETTING, type ModelVendor } from '@shared/model-vendor';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { LocalizedText } from '@shared/localized-text';
import { formatAccountsSubPage, parseAccountsSubPage, type AccountsSubPage, type BuiltinProviderModels, type UserModelFieldError } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useLocalizedText, type ViewText } from '@/composables/useLocalizedText';
import { useSettingsStore, type KeyProviderStatus } from '@/stores/useSettingsStore';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MENU_CONTENT, MENU_ITEM } from '@/components/chat-header/menuStyles';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { hasProviderLogo } from '@/components/icons/provider-logos';
import SettingsRow from '../SettingsRow.vue';
import AddModelPage from '../models/AddModelPage.vue';
import BuiltinHostRow from '../models/BuiltinHostRow.vue';
import BuiltinProviderPage from '../models/BuiltinProviderPage.vue';
import EndpointPage from '../models/EndpointPage.vue';
import ImportModelsPage from '../models/ImportModelsPage.vue';
import LlamaRouterPage from '../models/LlamaRouterPage.vue';
import NewLlamaRouterPage from '../models/NewLlamaRouterPage.vue';
import PiProvidersChooser from '../models/PiProvidersChooser.vue';
import PiProviderPage from '../models/PiProviderPage.vue';
import PiProviderRow from '../models/PiProviderRow.vue';
import ExtensionProviderPage from '../models/ExtensionProviderPage.vue';
import ExtensionProviderRow from '../models/ExtensionProviderRow.vue';
import { credentialSetUp, useCredentialStatus } from '../models/provider-status';
import ModelsJsonPage from '../models/ModelsJsonPage.vue';
import ModelsTransferStatus from '../models/ModelsTransferStatus.vue';
import ProvidersSkeleton from '../models/ProvidersSkeleton.vue';
import RoutedChip from '../models/RoutedChip.vue';
import UserProviderRow from '../models/UserProviderRow.vue';
import UserModelRoleNote from '../models/UserModelRoleNote.vue';
import HostAddSubrow, { type HostAddReason, type HostAddState } from '../models/HostAddSubrow.vue';
import { useScopeHost } from '../models/scope-host';
import { newRequestId } from '../models/endpoint-presets';
import { useModelsJsonEditor, useModelsJsonSave, type ModelsJsonDraft } from '../models/models-json-editor';
import { useModelsTransfer } from '../models/models-transfer';
import SettingAccount from '../controls/SettingAccount.vue';
import SettingSelect from '../controls/SettingSelect.vue';
import SettingSwitch from '../controls/SettingSwitch.vue';
import ForgeHostingGroup from '../forge/ForgeHostingGroup.vue';
import { useMemoryJudgeNames } from '../memory-judge-names';
import { useModelEffortPair } from '../model-effort-pair';
import { modelOptions, useUnavailableHint, UNSET_OPTION } from '../model-options';
import { useSettingsMachineHost, useSettingsPage, useSettingsTarget } from '../settings-view';
import { useSettingsLeave } from '../leave-guard';
import { rowMatches } from '../settings-rows';

const { t } = useI18n();
const unavailableHint = useUnavailableHint();
const page = useSettingsPage();
const target = useSettingsTarget();
const settingsStore = useSettingsStore();
const {
  claudeAuthMode,
  claudeAuthBusy,
  openaiAuthStatus,
  openaiChatGPTAuthInFlight,
  keyProviderStatus,
  classifierCredentials,
  classifierModels,
  memoryJudge,
  currentSettings,
  accountInfo,
  writableKeys,
  availableModels,
  hostCapabilities,
  userModels,
} = storeToRefs(settingsStore);
const { postMessage, onMessage } = usePlatformBridge();
const { rt, vt } = useLocalizedText();

// Every add and edit flow is a sub-page the modal's navigation holds, named by formatAccountsSubPage, except a
// built-in provider page's extra and change forms, which that page nests and keeps its own unsaved work under.
const subPage = computed<AccountsSubPage | undefined>(() => (page.subPage === undefined ? undefined : parseAccountsSubPage(page.subPage)));
const subPageKey = computed(() => page.subPage ?? '');

// The provider a save just added or changed, and core's saved line, shown on the list until another page opens.
const lastSave = ref<{ providerId: string; isNew: boolean; saved?: LocalizedText | undefined } | null>(null);

// Export, and the file read that starts an import; the import page applies what the user ticks.
const transfer = useModelsTransfer();
const { busy: transferBusy, notice: transferNotice, preview: importPreview } = transfer;

function openPage(next: AccountsSubPage): void {
  lastSave.value = null;
  transferNotice.value = null;
  page.openSubPage('accounts', formatAccountsSubPage(next));
}

// Back on the list, focus returns to the control that opened the page (data-opener), else to Add a model.
async function closePage(focus: string): Promise<void> {
  transferNotice.value = null;
  page.openSubPage('accounts', undefined);
  await nextTick();
  const opener = document.querySelector<HTMLElement>(`[data-opener="${CSS.escape(focus)}"]`) ?? document.querySelector<HTMLElement>('[data-opener="add"]');
  opener?.focus();
}

// A chat that needs a sign-in or a new key asks for settings with that account; the chat's model picker names a sub-page.
// The provider list belongs where the account rows do: a desktop scope tab that lists no account row (a host's, a project's) shows none of it.
const listShown = computed(() => {
  const meta = page.meta('account-anthropic');
  return page.query === '' && meta !== undefined && page.listed(meta);
});

// A remote chat's host tab lists the host's own models instead, or, while the host is not connected, only the
// block that connects it.
const machineHost = useSettingsMachineHost();
const scopeHostOf = useScopeHost();
const scopeHost = computed(() => scopeHostOf());
const hostName = computed(() => machineHost()?.name);
const hostListOff = computed(() => hostName.value !== undefined && scopeHost.value?.disconnected() === true);
const hostListShown = computed(() => hostName.value !== undefined && page.query === '' && !hostListOff.value);
const hostHeading = ref<HTMLElement | null>(null);
// The host's own list arrives after a Connect from its block, in this page or in the one a re-attach mounts; focus follows
// to its heading.
watch(hostHeading, (heading) => {
  if (heading && scopeHost.value?.takeListFocus() === true) heading.focus();
}, { flush: 'post' });

// the icons of the shell's banners for the same states
const HOST_AWAY_ICONS = { reconnecting: RefreshCw, signIn: KeyRound, failed: TriangleAlert, offline: CloudOff, appOutdated: CircleArrowUp } as const;
const HOST_AWAY_TONES = { reconnecting: 'text-(--d-warning-text)', signIn: 'text-(--d-warning-text)', failed: 'text-(--d-danger-text)', offline: 'text-(--d-warning-text)', appOutdated: 'text-(--d-info-text)' } as const;
// Main's state for the block's host, and Connect only for a host this computer saved, the only kind main connects.
const hostAway = computed(() => scopeHost.value?.away());
const offersConnect = computed(() => scopeHost.value?.hostId() !== undefined && !scopeHost.value.outdated()
  && (scopeHost.value.connecting.value || hostAway.value === undefined || hostAway.value.kind === 'offline' || hostAway.value.kind === 'failed'));
const connectFailure = ref<ViewText | undefined>();
watch(hostListOff, () => {
  connectFailure.value = undefined;
});

async function connectHost(): Promise<void> {
  const host = scopeHost.value;
  if (!host || host.connecting.value) return;
  connectFailure.value = undefined;
  const answer = await host.connect({ focusList: true });
  if (answer && !answer.ok) connectFailure.value = answer.error ?? { key: 'settingsModal.models.hosts.connectFailed', named: { host: hostName.value ?? '' } };
}

watch(target, (next) => {
  if (!listShown.value && !hostListShown.value) return;
  const named = next?.subPage === undefined ? undefined : parseAccountsSubPage(next.subPage);
  if (named) openPage(named);
  else if (next?.account) openPage({ kind: 'builtin', account: next.account });
}, { immediate: true });

// unknown: core has not published the account's status yet, so the row claims nothing about it.
interface AccountView {
  provider: SettingsAccountId;
  id: string;
  state: 'ok' | 'off' | 'busy' | 'unknown';
  status: string;
  action: string;
}

// Whether each model vendor has a credential, undefined until core publishes it; the account rows and the model choices both read this one answer.
const vendorSignedIn = computed<Record<ModelVendor, boolean | undefined>>(() => {
  const openai = openaiAuthStatus.value;
  return {
    anthropic: claudeAuthMode.value === null ? undefined : claudeAuthMode.value !== 'none',
    openai: openai === null ? undefined : openai.chatgpt.signedIn || openai.codex.signedIn || openai.apikey.configured,
    ...(Object.fromEntries(ACCOUNT_PROVIDER_IDS.map((provider) => {
      const status = keyProviderStatus.value[provider];
      return [provider, status === undefined ? undefined : credentialSetUp(status)];
    })) as Record<AccountProviderId, boolean | undefined>),
  };
});

const credentialStatus = useCredentialStatus();
const unknownAccount = (provider: SettingsAccountId): AccountView =>
  ({ provider, id: `account-${provider}`, state: 'unknown', status: '', action: t('settingsModal.account.manage') });

// A sign-in-only provider has no key to add or replace.
function keyAction(provider: AccountProviderId, status: KeyProviderStatus): string {
  if (!isKeyProviderId(provider)) return status.signedIn ? t('settingsModal.account.manage') : t('settingsModal.account.signIn');
  return status.configured ? t('settingsModal.account.replaceKey') : t('settingsModal.account.addKey');
}

const keyAccount = (provider: AccountProviderId): AccountView => {
  const status = keyProviderStatus.value[provider];
  const shown = credentialStatus(provider);
  if (status === undefined || shown === undefined) return unknownAccount(provider);
  return { provider, id: `account-${provider}`, state: shown.state, status: shown.text, action: keyAction(provider, status) };
};

function anthropicAccount(): AccountView {
  const mode = claudeAuthMode.value;
  if (claudeAuthBusy.value) {
    const action = mode === 'none' || mode === null ? t('settingsModal.account.signIn') : t('settingsModal.account.manage');
    return { provider: 'anthropic', id: 'account-anthropic', state: 'busy', status: t('settingsModal.account.signingIn'), action };
  }
  if (mode === null) return unknownAccount('anthropic');
  return {
    provider: 'anthropic',
    id: 'account-anthropic',
    state: mode === 'none' ? 'off' : 'ok',
    status: mode === 'none' ? t('settingsModal.account.notSetUp') : t(`claudeAuth.status.${mode}`),
    action: mode === 'none' ? t('settingsModal.account.signIn') : t('settingsModal.account.manage'),
  };
}

function openaiAccount(): AccountView {
  const status = openaiAuthStatus.value;
  const configured = vendorSignedIn.value.openai === true;
  if (openaiChatGPTAuthInFlight.value) {
    const action = configured ? t('settingsModal.account.manage') : t('settingsModal.account.signIn');
    return { provider: 'openai', id: 'account-openai', state: 'busy', status: t('settingsModal.account.signingIn'), action };
  }
  if (status === null) return unknownAccount('openai');
  const signedIn = status.chatgpt.signedIn || status.codex.signedIn;
  return {
    provider: 'openai',
    id: 'account-openai',
    state: configured ? 'ok' : 'off',
    status: signedIn ? t('settingsModal.account.signedIn') : configured ? t('settingsModal.account.keySaved') : t('settingsModal.account.notSetUp'),
    action: configured ? t('settingsModal.account.manage') : t('settingsModal.account.signIn'),
  };
}

const accounts = computed<AccountView[]>(() => [anthropicAccount(), openaiAccount(), ...ACCOUNT_PROVIDER_IDS.map((provider) => keyAccount(provider))]);

// A switch shows the value it sent until core acknowledges it, and core's picker providers after.
const pickerPending = ref<Partial<Record<ModelVendor, { requestId: string; shown: boolean }>>>({});

// A user-only setting: a remote chat's host tab cannot write it.
const pickerWritable = computed(() => writableKeys.value === undefined || writableKeys.value.has(MODEL_PICKER_SETTING));
// The switches wait for core's picker providers, which it publishes once pi has started.
const pickerProviders = computed(() => accountInfo.value?.pickerProviders);

function shownInPicker(vendor: SettingsAccountId): boolean {
  if (!isModelVendor(vendor)) return false;
  return pickerPending.value[vendor]?.shown ?? pickerProviders.value?.includes(vendor) ?? false;
}

function setShownInPicker(vendor: SettingsAccountId, shown: boolean): void {
  if (!isModelVendor(vendor)) return;
  const requestId = `model-picker-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  pickerPending.value = { ...pickerPending.value, [vendor]: { requestId, shown } };
  postMessage({ type: 'setModelPickerProvider', provider: vendor, shown, requestId });
}

function handlePickerAck(msg: ExtensionToWebviewMessage): void {
  if (msg.type !== 'setModelPickerProviderAck' || pickerPending.value[msg.provider]?.requestId !== msg.requestId) return;
  const { [msg.provider]: _settled, ...rest } = pickerPending.value;
  pickerPending.value = rest;
}

// Core copies its own file error: the desktop settings overlay may not write the clipboard.
const copy = ref<{ requestId: string; state: 'pending' | 'copied' | 'failed' } | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;
const COPIED_FEEDBACK_MS = 2000;

function copyFileError(): void {
  if (copy.value?.state === 'pending') return;
  const requestId = newRequestId('user-models-copy');
  copy.value = { requestId, state: 'pending' };
  postMessage({ type: 'copyUserModelsFileError', requestId });
}

function handleCopyAck(msg: ExtensionToWebviewMessage): void {
  if (msg.type !== 'copyUserModelsFileErrorAck' || msg.requestId !== copy.value?.requestId) return;
  if (copiedTimer !== null) clearTimeout(copiedTimer);
  copy.value = { requestId: msg.requestId, state: msg.ok ? 'copied' : 'failed' };
  copiedTimer = msg.ok ? setTimeout(() => (copy.value = null), COPIED_FEEDBACK_MS) : null;
}

// The desktop overlay edits models.json on its own page; VS Code opens it in an editor tab, which pi's schema checks.
const jsonEditor = useModelsJsonEditor();
// The page the editor was opened from and the control that opened it, where its Back returns.
const jsonReturn = ref<{ page: AccountsSubPage | undefined; opener: string }>({ page: undefined, opener: 'more' });

function openModelsFile(opener: string): void {
  if (!jsonEditor) {
    postMessage({ type: 'openUserModelsFile' });
    return;
  }
  jsonReturn.value = { page: subPage.value, opener };
  openPage({ kind: 'json' });
}

async function closeModelsFile(): Promise<void> {
  const { page: from, opener } = jsonReturn.value;
  if (from === undefined) {
    await closePage(opener);
    return;
  }
  openPage(from);
  await nextTick();
  document.querySelector<HTMLElement>(`[data-opener="${CSS.escape(opener)}"]`)?.focus();
}

// The raw editor's unsaved text survives the import preview, unless an import changed the file under it.
const jsonDraft = ref<ModelsJsonDraft | null>(null);
const importFrom = ref<'json' | 'list'>('list');

// The editor page guards the draft while it is mounted, and this guard ends once it has mounted; otherwise this does.
const jsonPageMounted = ref(false);
const jsonSave = useModelsJsonSave();
// Core's refusal of the kept draft's save, shown on the import preview.
const draftSaveErrors = ref<UserModelFieldError[]>([]);
const leave = useSettingsLeave();
let draftGuard: EffectScope | null = null;
// A cleared draft leaves its guard registered and clean: dropping it then would cancel the modal's question as it is answered.
watch([jsonDraft, jsonPageMounted], ([draft, pageMounted]) => {
  if (pageMounted) {
    draftGuard?.stop();
    draftGuard = null;
  } else if (draft && !draftGuard) {
    draftGuard = effectScope(true);
    draftGuard.run(() => leave.register({
      name: 'models.json',
      dirty: () => jsonDraft.value !== null,
      canSave: () => jsonDraft.value?.valid !== false,
      async save() {
        const kept = jsonDraft.value;
        if (!kept) return true;
        draftSaveErrors.value = [];
        const ack = await jsonSave.save(kept);
        if (!ack) return false;
        draftSaveErrors.value = ack.errors;
        if (ack.ok && jsonDraft.value === kept) jsonDraft.value = null;
        return ack.ok;
      },
      discard: () => (jsonDraft.value = null),
    }));
  }
}, { flush: 'sync' });
watch(jsonDraft, () => (draftSaveErrors.value = []));
onScopeDispose(() => draftGuard?.stop());

function pickImportFile(from: 'json' | 'list'): void {
  importFrom.value = from;
  transfer.pickImportFile();
}

watch(importPreview, (preview) => {
  if (preview) openPage({ kind: 'import' });
});
// The preview page exists only for a file core holds; opened any other way it shows the list.
watch(() => subPage.value?.kind === 'import' && importPreview.value === null, (orphan) => {
  if (orphan) page.openSubPage('accounts', undefined);
}, { immediate: true });

async function leaveImport(): Promise<void> {
  if (importFrom.value === 'json') openPage({ kind: 'json' });
  else await closePage('more');
}

async function onImported(count: number): Promise<void> {
  jsonDraft.value = null;
  await leaveImport();
  transfer.imported(count);
}

function onImportCancel(): void {
  transfer.cancelImport();
  void leaveImport();
}

const routeOf = (account: SettingsAccountId): BuiltinProviderModels['route'] => userModels.value?.builtins.find((entry) => entry.account === account)?.route;
// The built-in accounts whose models.json entries core writes, which the chooser's built-in cards offer.
const builtinChoices = computed(() => (userModels.value?.builtins ?? []).map((entry) => ({ account: entry.account, name: accountName(entry.account), supports: entry.supports })));

let stopAcks: (() => void) | null = null;
onMounted(() => {
  const stops = [onMessage(handlePickerAck), onMessage(handleCopyAck)];
  stopAcks = () => stops.forEach((stop) => stop());
});
onUnmounted(() => {
  stopAcks?.();
  if (copiedTimer !== null) clearTimeout(copiedTimer);
});

const providers = computed(() => userModels.value?.providers ?? []);
// The built-in providers whose models.json entries add, change or route models; core lists every built-in account.
const definedBuiltins = computed(() => (userModels.value?.builtins ?? []).filter((entry) => entry.extras.length > 0 || entry.overrides.length > 0 || entry.route !== undefined));
// Core published every built-in account's status, none has a credential, and no provider is defined.
const nothingSetUp = computed(() => userModels.value !== null && providers.value.length === 0 && listedPiProviders.value.length === 0
  && userModels.value.extensionProviders.length === 0 && definedBuiltins.value.length === 0 && accounts.value.every((account) => account.state === 'off'));
// The host's own list holds nothing: the empty block, with the host's lede as its body.
const hostListEmpty = computed(() => userModels.value !== null && providers.value.length === 0 && listedPiProviders.value.length === 0
  && userModels.value.extensionProviders.length === 0 && definedBuiltins.value.length === 0);
const accountName = (account: SettingsAccountId): string => t(`settingsModal.rows.${account}.label`);
// The list holds an account row this tab and search show, by SettingsRow's own test, or a provider row; else it is left out.
const accountRowsShown = computed(() => accounts.value.some((account) => {
  const meta = page.meta(account.id);
  return meta !== undefined && page.listed(meta) && rowMatches(meta, page.query, t);
}));
const providerRowsShown = computed(() => (listShown.value || hostListShown.value)
  && (providers.value.length > 0 || listedPiProviders.value.length > 0 || (userModels.value?.extensionProviders.length ?? 0) > 0
    || (hostListShown.value && definedBuiltins.value.length > 0)));

// A remote chat's User tab: this computer's built-in extras the chat's host does not have yet, which Add to <host> copies
// into the host's own list, or which its daemon is too old to take until Update. An answer stays on the row until the page changes.
const hostAdds = ref<Partial<Record<string, HostAddState>>>({});
// shown only while the row still needs the update
const hostUpdateFailures = ref<Partial<Record<string, HostAddState>>>({});
const hostEntries = computed(() => new Map((userModels.value?.builtins ?? [])
  .filter((entry) => entry.hostReason !== undefined || hostAdds.value[entry.provider] !== undefined)
  .map((entry) => [entry.account, {
    entry,
    models: [...entry.extras.map((model) => model.id), ...entry.overrides.map((override) => override.modelId)],
    reason: hostReasonView(entry),
    state: entry.hostReason?.reason !== 'needs-update' ? hostAdds.value[entry.provider]
      : scopeHost.value?.updating.value === true ? { state: 'busy' as const } : hostUpdateFailures.value[entry.provider],
  }])));

// Update is main's, so only the overlay of a remote chat whose host this computer saved offers it, as a provider row's reason does
function hostReasonView(entry: BuiltinProviderModels): HostAddReason | undefined {
  const reason = entry.hostReason;
  if (reason === undefined) return undefined;
  if (reason.reason === 'add-to-host') return { kind: 'add-to-host', text: rt(reason.text), action: rt(reason.action) };
  if (scopeHost.value?.hostId() === undefined) return { kind: 'needs-update', text: rt(reason.text) };
  const action = rt(reason.action);
  return { kind: 'needs-update', text: rt(reason.text), action, label: t('settingsModal.models.actionLabel', { action, name: reason.host }) };
}

function runHostAction(entry: BuiltinProviderModels): void {
  if (entry.hostReason?.reason === 'needs-update') void updateHost(entry);
  else void addToHost(entry);
}

async function updateHost(entry: BuiltinProviderModels): Promise<void> {
  const reason = entry.hostReason;
  const host = scopeHost.value;
  if (!host || reason?.reason !== 'needs-update') return;
  const { [entry.provider]: _cleared, ...rest } = hostUpdateFailures.value;
  hostUpdateFailures.value = rest;
  const answer = await host.update();
  if (answer?.outcome === 'failed') {
    hostUpdateFailures.value = { ...hostUpdateFailures.value, [entry.provider]: { state: 'failed', error: answer.error ?? { key: 'settingsModal.models.hosts.updateFailed', named: { host: reason.host } } } };
  }
}

async function addToHost(entry: BuiltinProviderModels): Promise<void> {
  const reason = entry.hostReason;
  const host = scopeHost.value;
  if (!host || reason?.reason !== 'add-to-host' || hostAdds.value[entry.provider]?.state === 'busy') return;
  hostAdds.value = { ...hostAdds.value, [entry.provider]: { state: 'busy' } };
  const answer = await host.addToHost(entry.provider);
  if (answer === undefined) {
    const { [entry.provider]: _dropped, ...rest } = hostAdds.value;
    hostAdds.value = rest;
    return;
  }
  hostAdds.value = {
    ...hostAdds.value,
    [entry.provider]: answer.ok ? { state: 'added', host: reason.host } : { state: 'failed', error: answer.error ?? { key: 'settingsModal.models.hosts.addFailed', named: { host: reason.host } } },
  };
}
watch(subPageKey, () => {
  hostAdds.value = {};
  hostUpdateFailures.value = {};
});
const builtinAccount = computed(() => {
  const shown = subPage.value;
  return shown?.kind === 'builtin' ? accounts.value.find((account) => account.provider === shown.account) : undefined;
});
const endpointPage = computed(() => (subPage.value?.kind === 'endpoint' || subPage.value?.kind === 'newEndpoint' ? subPage.value : undefined));

function onSaved(result: { providerId: string; isNew: boolean; saved?: LocalizedText | undefined }): void {
  lastSave.value = result;
  void closePage(`endpoint:${result.providerId}`);
}

// One of pi's other providers: a row once listed, else a choice in the chooser, whose back link the page then names.
const piProviders = computed(() => userModels.value?.piProviders ?? []);
const listedPiProviders = computed(() => piProviders.value.filter((view) => view.listed));
const piProviderPage = computed(() => {
  const shown = subPage.value;
  return shown?.kind === 'piProvider' ? piProviders.value.find((view) => view.id === shown.providerId) : undefined;
});
const extensionPage = computed(() => {
  const shown = subPage.value;
  return shown?.kind === 'extension' ? userModels.value?.extensionProviders.find((view) => view.id === shown.providerId) : undefined;
});
const llamaPage = computed(() => {
  const shown = subPage.value;
  return shown?.kind === 'llama' ? providers.value.find((provider) => provider.id === shown.providerId && provider.router !== undefined) : undefined;
});
const piFromChooser = ref(false);
// Whether the open provider page's provider had a row when the page opened, so a save that adds it lands as a new row.
const piListedAtOpen = ref<boolean | undefined>(undefined);
// Core's saved line of the open provider page's last selection save, which the list shows once the user goes back.
const piSaved = ref<LocalizedText | undefined>(undefined);
watch(() => (subPage.value?.kind === 'piProvider' ? subPageKey.value : null), (key) => {
  piListedAtOpen.value = key === null ? undefined : piProviderPage.value?.listed;
  piSaved.value = undefined;
  if (key === null) piFromChooser.value = false;
}, { immediate: true });
// A page from the chooser leads back to it while its provider has no row; once it has one, the chooser no longer offers it.
const piBackToChooser = computed(() => piFromChooser.value && piProviderPage.value?.listed === false);

function openPiProvider(providerId: string): void {
  openPage({ kind: 'piProvider', providerId });
  piFromChooser.value = true;
  chooserReturnTo.value = undefined;
}

// The provider page the chooser was left for, whose card takes focus when the chooser shows again, and the chooser's search.
const chooserReturnTo = ref<string | undefined>(undefined);
const chooserQuery = ref('');
watch(() => subPage.value?.kind, (kind) => {
  if (kind === 'piProviders' || kind === 'piProvider') return;
  chooserReturnTo.value = undefined;
  chooserQuery.value = '';
});

async function closePiProvider(): Promise<void> {
  const view = piProviderPage.value;
  if (piBackToChooser.value) {
    openPage({ kind: 'piProviders' });
    chooserReturnTo.value = view?.id;
    return;
  }
  // A save stays on the page (WCAG 3.2.5), so its row arrives, with core's saved line, as the user comes back to the list.
  if (view && (piSaved.value !== undefined || (piListedAtOpen.value === false && view.listed))) {
    lastSave.value = { providerId: view.id, isNew: piListedAtOpen.value === false && view.listed, saved: piSaved.value };
  }
  await closePage(view ? `piProvider:${view.id}` : 'add');
}

// A provider page core lists no provider for (renamed, removed, or a stale link) shows the list instead.
watch(() => userModels.value !== null && ((subPage.value?.kind === 'piProvider' && !piProviderPage.value) || (subPage.value?.kind === 'extension' && !extensionPage.value)
  || (subPage.value?.kind === 'llama' && !llamaPage.value)), (orphan) => {
  if (orphan) page.openSubPage('accounts', undefined);
}, { immediate: true });
// An edit page opened for a provider core does not list (a stale link) waits for no form; one removed while its form is open,
// a delete included, leaves through the form itself, so this checks only as the page opens or core's state first arrives.
watch([subPageKey, () => userModels.value === null], () => {
  const shown = subPage.value;
  if (userModels.value !== null && shown?.kind === 'endpoint' && !providers.value.some((provider) => provider.id === shown.providerId)) page.openSubPage('accounts', undefined);
}, { immediate: true });

// The host resolves these settings against the chat's model list (the catalog, then the user's models), with core's marks.
const modelChoices = computed(() => modelOptions(availableModels.value, t, (model) =>
  (model.origin !== undefined || vendorSignedIn.value[modelVendor(model)] !== false ? unavailableHint(model) : t('settings.modelNotSignedIn'))));

const explore = useModelEffortPair({
  read: () => currentSettings.value.explore,
  store: (next) => settingsStore.setExploreSettings(next),
  modelKey: 'damocles.explore.model',
  effortKey: 'damocles.explore.effort',
  modelMessage: (model) => ({ type: 'setExploreModel', model }),
  effortMessage: (effort) => ({ type: 'setExploreEffort', effort }),
  effortUnsetLabel: () => t('settings.explore.effortDefault'),
});
const exploreModelChoices = computed(() => [{ value: UNSET_OPTION, label: t('settings.explore.modelDefault') }, ...modelChoices.value]);

const background = useModelEffortPair({
  read: () => currentSettings.value.background,
  store: (next) => settingsStore.setBackgroundSettings(next),
  modelKey: 'damocles.background.model',
  effortKey: 'damocles.background.effort',
  modelMessage: (model) => ({ type: 'setBackgroundModel', model }),
  effortMessage: (effort) => ({ type: 'setBackgroundEffort', effort }),
  effortUnsetLabel: () => t('settings.background.effortPerJob'),
});
const backgroundModelChoices = computed(() => [{ value: UNSET_OPTION, label: t('settings.background.modelAutomatic') }, ...modelChoices.value]);
const isUserModel = (value: string): boolean => value !== '' && availableModels.value.find((model) => model.value === value)?.origin !== undefined;
const backgroundUserModel = computed(() => isUserModel(currentSettings.value.background.model));
const judgeUserModel = computed(() => isUserModel(currentSettings.value.judge.choice));

const judge = useModelEffortPair({
  read: () => ({ model: currentSettings.value.judge.choice, effort: currentSettings.value.judge.effort }),
  store: ({ model, effort }) => settingsStore.setJudgeSettings({ choice: model, effort }),
  modelKey: 'damocles.memory.judge',
  effortKey: 'damocles.memory.judgeEffort',
  modelMessage: (choice) => ({ type: 'setMemoryJudge', judge: choice }),
  effortMessage: (effort) => ({ type: 'setMemoryJudgeEffort', effort }),
  effortUnsetLabel: () => t('settings.background.effortPerJob'),
});
const { providerName, judgeText } = useMemoryJudgeNames();
function classifierOption(ref: ClassifierModelRef, label: string, hint: string | undefined) {
  return {
    value: classifierChoice(ref),
    label,
    group: { key: `classifier:${ref.provider}`, label: t('settings.memoryJudge.classifierGroup', { provider: providerName(ref.provider) }), logo: hasProviderLogo(ref.provider) ? ref.provider : undefined },
    ...(hint === undefined ? {} : { disabled: true, hint }),
  };
}
// A classifier whose key is missing stays listed, disabled with the reason, so the choice is discoverable; a chosen one the
// catalog no longer lists stays shown as unavailable.
const judgeChoices = computed(() => {
  const listed = classifierModels.value.map((model) => {
    const credential = classifierCredentials.value?.[model.provider] ?? 'ok';
    return classifierOption(model, model.name, credential === 'ok' ? undefined : t(`settings.memoryJudge.unavailable.${credential}`));
  });
  const chosen = forcedClassifierOf(currentSettings.value.judge.choice);
  // until the host's first status no catalog is known, so the choice shows without a verdict
  const statusKnown = classifierCredentials.value !== null;
  const missing = chosen && !classifierModels.value.some((model) => model.provider === chosen.provider && model.id === chosen.id)
    ? [classifierOption(chosen, chosen.id, statusKnown ? t('settings.memoryJudge.unavailable.not-in-catalog') : undefined)]
    : [];
  return [{ value: UNSET_OPTION, label: t('settings.memoryJudge.automatic') }, ...listed, ...missing, ...modelChoices.value];
});
// The host's reason the chosen judge cannot run, shown where the choice is made.
const judgeWarning = computed(() => {
  const status = memoryJudge.value;
  return status?.kind === 'none' && status.forced ? t('typesafe.memoryJudge.label', { judge: judgeText(status) }) : '';
});
</script>

<template>
  <div
    v-if="hostListOff"
    class="d-rise mt-2 flex flex-col items-center gap-1.5 rounded-10 border border-dashed border-(--d-border2) px-4 py-6 text-center text-12.5 text-(--d-muted)"
    data-testid="host-list-disconnected"
  >
    <span class="d-state-icon mb-1 grid size-9 place-items-center rounded-10 bg-(--d-hover) text-(--d-muted)">
      <Unplug
        class="size-4"
        aria-hidden="true"
      />
    </span>
    <p class="text-13 font-semibold text-(--d-text)">
      {{ t('settingsModal.models.hosts.title', { host: hostName }) }}
    </p>
    <!-- a host this app is too old for takes no Connect: its away line says what mends it -->
    <p
      v-if="!scopeHost?.outdated()"
      class="max-w-md text-pretty"
    >
      {{ t('settingsModal.models.hosts.disconnected', { host: hostName }) }}
    </p>
    <!-- main's words for the host's state, as its banners say them; each new state swaps in, a reconnect's icon breathes -->
    <Transition
      name="t-swap-box"
      mode="out-in"
    >
      <p
        v-if="hostAway"
        :key="hostAway.kind"
        class="mt-1 flex max-w-md items-start justify-center gap-1.5 text-12 text-pretty"
        :class="HOST_AWAY_TONES[hostAway.kind]"
        :data-state="hostAway.kind"
        data-testid="host-list-away"
      >
        <component
          :is="HOST_AWAY_ICONS[hostAway.kind]"
          class="mt-0.5 size-3.5 flex-none"
          :class="hostAway.kind === 'reconnecting' && 'd-pulsing'"
          aria-hidden="true"
        />
        <span
          class="tabular-nums"
          data-testid="host-list-away-text"
        >{{ hostAway.text }}</span>
      </p>
    </Transition>
    <div
      v-if="offersConnect || (hostAway && hostAway.actions.length > 0)"
      class="d-fade-in mt-2 flex flex-wrap justify-center gap-2"
    >
      <button
        v-if="offersConnect"
        type="button"
        class="sm-button sm-button-primary"
        :aria-label="t('settingsModal.models.actionLabel', { action: t('settingsModal.models.hosts.connect'), name: hostName })"
        :aria-disabled="scopeHost?.connecting.value ? 'true' : undefined"
        data-testid="host-list-connect"
        @click="connectHost"
      >
        <LoaderCircle
          v-if="scopeHost?.connecting.value"
          class="d-spinning size-3.5"
          aria-hidden="true"
        />{{ t('settingsModal.models.hosts.connect') }}
      </button>
      <button
        v-for="action in hostAway?.actions ?? []"
        :key="action.id"
        type="button"
        class="sm-button"
        :data-testid="`host-list-${action.id}`"
        @click="action.run()"
      >
        {{ action.label }}
      </button>
    </div>
    <!-- always mounted, so a screen reader hears each failure as it lands -->
    <p
      role="status"
      class="max-w-md text-12 text-pretty text-(--d-danger-text)"
      data-testid="host-list-connect-status"
    >
      <Transition name="t-tuck">
        <span
          v-if="connectFailure"
          class="mt-1 flex items-start gap-1.5"
          data-testid="host-list-connect-failed"
        >
          <CircleAlert
            class="mt-0.5 size-3.5 flex-none"
            aria-hidden="true"
          /><span class="wrap-anywhere">{{ vt(connectFailure) }}</span>
        </span>
      </Transition>
    </p>
  </div>
  <AddModelPage
    v-else-if="subPage?.kind === 'addModel'"
    :builtins="builtinChoices"
    @back="closePage('add')"
    @preset="(preset) => openPage({ kind: 'newEndpoint', preset })"
    @builtin="(account) => openPage({ kind: 'builtin', account })"
    @pi-providers="openPage({ kind: 'piProviders' })"
    @llama-router="openPage({ kind: 'newLlama' })"
    @import="pickImportFile('list')"
  >
    <ModelsTransferStatus
      :notice="transferNotice"
      :busy="transferBusy !== null"
      @pick-import-file="pickImportFile('list')"
    />
  </AddModelPage>
  <PiProvidersChooser
    v-else-if="subPage?.kind === 'piProviders'"
    v-model:query="chooserQuery"
    :return-to="chooserReturnTo"
    @back="closePage('add')"
    @pick="openPiProvider"
  />
  <PiProviderPage
    v-else-if="piProviderPage"
    :key="subPageKey"
    :view="piProviderPage"
    :back="piBackToChooser ? t('piProvider.chooser.title') : undefined"
    @back="closePiProvider"
    @saved="(saved) => (piSaved = saved)"
  />
  <ExtensionProviderPage
    v-else-if="extensionPage"
    :key="subPageKey"
    :view="extensionPage"
    @back="closePage(`extension:${extensionPage.id}`)"
  />
  <LlamaRouterPage
    v-else-if="llamaPage"
    :key="subPageKey"
    :provider="llamaPage"
    @back="closePage(`llama:${llamaPage.id}`)"
  />
  <NewLlamaRouterPage
    v-else-if="subPage?.kind === 'newLlama'"
    @back="closePage('add')"
    @saved="(providerId) => openPage({ kind: 'llama', providerId })"
  />
  <ProvidersSkeleton v-else-if="(subPage?.kind === 'piProvider' || subPage?.kind === 'extension' || subPage?.kind === 'llama') && userModels === null" />
  <ModelsJsonPage
    v-else-if="subPage?.kind === 'json' && jsonEditor"
    v-model:draft="jsonDraft"
    :transfer-busy="transferBusy !== null"
    @vue:mounted="jsonPageMounted = true"
    @vue:unmounted="jsonPageMounted = false"
    @back="closeModelsFile"
    @import="pickImportFile('json')"
    @export="transfer.exportFile()"
  >
    <template #transfer>
      <ModelsTransferStatus
        :notice="transferNotice"
        :busy="transferBusy !== null"
        @pick-import-file="pickImportFile('json')"
      />
    </template>
  </ModelsJsonPage>
  <ImportModelsPage
    v-else-if="subPage?.kind === 'import' && importPreview"
    :key="importPreview.token"
    :preview="importPreview"
    :back="importFrom === 'json' ? t('settingsModal.models.json.title') : undefined"
    :draft-errors="draftSaveErrors"
    @cancel="onImportCancel"
    @imported="onImported"
  />
  <EndpointPage
    v-else-if="endpointPage"
    :key="subPageKey"
    :page="endpointPage"
    @back="closePage(endpointPage.kind === 'endpoint' ? `endpoint:${endpointPage.providerId}` : 'add')"
    @saved="onSaved"
    @deleted="closePage('add')"
  />
  <BuiltinProviderPage
    v-else-if="builtinAccount"
    :key="subPageKey"
    :account="builtinAccount.provider"
    :name="accountName(builtinAccount.provider)"
    :state="builtinAccount.state"
    :status="builtinAccount.status"
    :open="target?.account === builtinAccount.provider || builtinAccount.state === 'off'"
    @back="closePage(`builtin:${builtinAccount.provider}`)"
    @open-file="openModelsFile('models-json')"
  >
    <label
      v-if="pickerWritable && pickerProviders !== undefined && isModelVendor(builtinAccount.provider)"
      class="sm-field-row mt-3"
    >
      <SettingSwitch
        :model-value="shownInPicker(builtinAccount.provider)"
        :aria-labelledby="`settings-account-${builtinAccount.provider}-picker`"
        :data-testid="`model-picker-switch-${builtinAccount.provider}`"
        @update:model-value="(shown: boolean) => setShownInPicker(builtinAccount!.provider, shown)"
      />
      <span
        :id="`settings-account-${builtinAccount.provider}-picker`"
        class="sm-field-label flex-1"
      >{{ t('settingsModal.account.showInPicker') }}</span>
    </label>
  </BuiltinProviderPage>
  <template v-else>
    <template v-if="listShown || hostListShown">
      <div
        v-if="hostListShown"
        class="flex min-w-0 flex-col gap-1"
      >
        <h3
          ref="hostHeading"
          tabindex="-1"
          class="text-15 font-semibold tracking-[-.01em] wrap-anywhere focus-visible:outline-hidden"
          data-testid="host-list-heading"
        >
          {{ t('settingsModal.models.hosts.title', { host: hostName }) }}
        </h3>
        <!-- the empty block below says it as its body -->
        <p
          v-if="!hostListEmpty"
          class="text-12.5 text-pretty text-(--d-muted)"
        >
          {{ t('settingsModal.models.hosts.lede', { host: hostName }) }}
        </p>
      </div>
      <p
        v-else-if="userModels?.chat"
        class="my-1 flex items-center gap-2 text-12 text-(--d-muted)"
        data-testid="user-models-chat-note"
      >
        <span
          class="mx-0.5 size-2 flex-none rounded-full transition-colors duration-200"
          :class="scopeHost?.connected() === false ? 'bg-(--d-faint-fill)' : 'bg-(--d-success-fill)'"
          aria-hidden="true"
        />{{ rt(userModels.chat.note) }}
      </p>
      <div
        v-if="userModels?.fileError"
        class="sm-banner items-start border-[color-mix(in_srgb,var(--d-danger-fill)_38%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_9%,transparent)]"
        role="alert"
        data-testid="user-models-file-error"
      >
        <CircleAlert
          class="mt-0.5 size-4 flex-none text-(--d-danger-text)"
          aria-hidden="true"
        />
        <div class="sm-banner-text flex flex-col gap-1">
          <p class="font-semibold">
            {{ t('settingsModal.models.fileError.title') }}
          </p>
          <p class="sm-hint">
            {{ t('settingsModal.models.fileError.body') }}
          </p>
          <code
            class="font-mono text-11.5 wrap-anywhere text-(--d-danger-text) select-text"
            data-testid="user-models-file-error-detail"
          >{{ rt(userModels.fileError.detail) }}</code>
          <p
            v-if="copy?.state === 'failed'"
            class="sm-hint sm-hint-error"
            role="alert"
          >
            {{ t('settingsModal.models.fileError.copyFailed') }}
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="sm-button"
            data-opener="file-error"
            data-testid="user-models-open-file"
            @click="openModelsFile('file-error')"
          >
            <FileJson
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.openModelsJson') }}
          </button>
          <button
            type="button"
            class="sm-button border-transparent"
            :aria-disabled="copy?.state === 'pending' ? 'true' : undefined"
            data-testid="user-models-copy-error"
            @click="copyFileError"
          >
            <span
              :key="copy?.state === 'copied' ? 'copied' : 'copy'"
              aria-live="polite"
              class="d-swap-in"
            >{{ copy?.state === 'copied' ? t('settingsModal.models.fileError.copied') : t('settingsModal.models.fileError.copy') }}</span>
          </button>
        </div>
      </div>
      <div
        v-if="userModels?.locationReset"
        class="sm-banner sm-banner-warning"
        role="status"
        data-testid="user-models-location-reset"
      >
        <span class="sm-banner-text">{{ rt(userModels.locationReset.notice) }}</span>
        <button
          v-if="userModels.locationReset.providerIds[0] !== undefined"
          type="button"
          class="sm-button"
          @click="openPage({ kind: 'endpoint', providerId: userModels.locationReset.providerIds[0] })"
        >
          {{ t('settingsModal.models.review') }}
        </button>
      </div>
      <p
        v-if="lastSave?.saved"
        :key="lastSave.providerId"
        class="d-swap-in mt-1 flex items-center gap-2 text-12 text-(--d-success-text)"
        role="status"
        data-testid="user-models-saved"
      >
        <CircleCheck
          class="d-state-icon size-3.5"
          aria-hidden="true"
        />{{ rt(lastSave.saved) }}
      </p>
      <div class="sm-group-head flex items-center gap-2">
        <span class="flex-1">{{ t('settingsModal.models.providers') }}</span>
        <span class="flex items-center gap-1.5 tracking-normal normal-case">
          <!-- a host's own list offers only Add a model -->
          <DropdownMenu v-if="!hostListShown">
            <DropdownMenuTrigger
              class="sm-icon-button size-7"
              :aria-label="t('settingsModal.models.moreActions')"
              :title="t('settingsModal.models.moreActions')"
              data-opener="more"
              data-testid="user-models-more"
            >
              <Ellipsis
                class="size-4"
                aria-hidden="true"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              :class="MENU_CONTENT"
              :aria-label="t('settingsModal.models.moreActions')"
            >
              <DropdownMenuItem
                :class="[MENU_ITEM, 'items-start']"
                data-testid="user-models-edit-json"
                @select="openModelsFile('more')"
              >
                <FileJson
                  class="mt-0.5 size-3.5 flex-none"
                  aria-hidden="true"
                />
                <span class="flex min-w-0 flex-col">
                  {{ t('settingsModal.models.editModelsJson') }}
                  <span
                    v-if="!jsonEditor"
                    class="text-11 text-(--d-faint-text)"
                    data-testid="user-models-vscode-note"
                  >{{ t('settingsModal.models.json.vscodeNote') }}</span>
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                :class="MENU_ITEM"
                :disabled="transferBusy !== null"
                data-testid="user-models-import"
                @select="pickImportFile('list')"
              >
                <Upload
                  class="size-3.5 flex-none"
                  aria-hidden="true"
                />{{ t('settingsModal.models.json.importFile') }}
              </DropdownMenuItem>
              <DropdownMenuItem
                :class="[MENU_ITEM, 'items-start']"
                :disabled="transferBusy !== null"
                data-testid="user-models-export"
                @select="transfer.exportFile()"
              >
                <Download
                  class="mt-0.5 size-3.5 flex-none"
                  aria-hidden="true"
                />
                <span class="flex min-w-0 flex-col">
                  {{ t('settingsModal.models.json.exportFile') }}
                  <span class="text-11 text-(--d-faint-text)">{{ t('settingsModal.models.json.exportHint') }}</span>
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            class="sm-button sm-button-primary"
            data-opener="add"
            data-testid="user-models-add"
            @click="openPage({ kind: 'addModel' })"
          >
            <Plus
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.addModel') }}
          </button>
        </span>
      </div>
      <ModelsTransferStatus
        :notice="transferNotice"
        :busy="transferBusy !== null"
        @pick-import-file="pickImportFile('list')"
      />
      <div
        v-if="hostListShown ? hostListEmpty : nothingSetUp"
        class="d-rise flex flex-col items-center gap-1.5 rounded-10 border border-dashed border-(--d-border2) px-4 py-6 text-center text-12.5 text-(--d-muted)"
        data-testid="user-models-empty"
      >
        <span class="d-state-icon mb-1 grid size-9 place-items-center rounded-10 bg-(--d-accent-soft) text-(--d-accent-text)">
          <Cpu
            class="size-4"
            aria-hidden="true"
          />
        </span>
        <p class="text-13 font-semibold text-(--d-text)">
          {{ t('settingsModal.models.empty.title') }}
        </p>
        <p class="max-w-md text-pretty">
          {{ hostListShown ? t('settingsModal.models.hosts.lede', { host: hostName }) : t('settingsModal.models.empty.body') }}
        </p>
        <div class="mt-2 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            class="sm-button sm-button-primary"
            @click="openPage({ kind: 'addModel' })"
          >
            <Plus
              class="size-3.5"
              aria-hidden="true"
            />{{ t('settingsModal.models.addModel') }}
          </button>
          <button
            v-if="!hostListShown"
            type="button"
            class="sm-button"
            @click="openPage({ kind: 'builtin', account: 'anthropic' })"
          >
            {{ t('settingsModal.models.empty.signInAnthropic') }}
          </button>
        </div>
      </div>
    </template>
    <ul
      v-if="accountRowsShown || providerRowsShown"
      :aria-label="hostListShown ? t('settingsModal.models.hosts.title', { host: hostName }) : t('settingsModal.models.providers')"
      data-testid="user-models-providers"
    >
      <SettingsRow
        v-for="account in accounts"
        :id="account.id"
        :key="account.id"
        list-item
      >
        <template #label-start>
          <ProviderLogo
            :provider="account.provider"
            class="size-4"
          />
        </template>
        <template
          v-if="listShown && (routeOf(account.provider) || hostEntries.has(account.provider))"
          #note
        >
          <div
            v-if="routeOf(account.provider)"
            class="mt-1 flex min-w-0"
          >
            <RoutedChip
              :host-port="routeOf(account.provider)!.hostPort"
              :url="routeOf(account.provider)!.baseUrl"
            />
          </div>
          <HostAddSubrow
            v-if="hostEntries.get(account.provider)"
            :models="hostEntries.get(account.provider)!.models"
            :reason="hostEntries.get(account.provider)!.reason"
            :add="hostEntries.get(account.provider)!.state"
            :disabled="!scopeHost || !scopeHost.connected()"
            @act="runHostAction(hostEntries.get(account.provider)!.entry)"
          />
        </template>
        <SettingAccount
          :state="account.state"
          :status="account.status"
          :action="account.action"
          :action-label="`${account.action}: ${accountName(account.provider)}`"
          :opener="`builtin:${account.provider}`"
          @toggle="openPage({ kind: 'builtin', account: account.provider })"
        />
      </SettingsRow>
      <template v-if="listShown || hostListShown">
        <template v-if="hostListShown">
          <BuiltinHostRow
            v-for="entry in definedBuiltins"
            :key="`builtin:${entry.account}`"
            :entry="entry"
            :name="accountName(entry.account)"
            @manage="openPage({ kind: 'builtin', account: entry.account })"
          />
        </template>
        <UserProviderRow
          v-for="provider in providers"
          :key="provider.id"
          :provider="provider"
          :arrived="lastSave?.isNew === true && lastSave.providerId === provider.id"
          @edit="openPage(provider.router ? { kind: 'llama', providerId: provider.id } : { kind: 'endpoint', providerId: provider.id })"
          @open-file="openModelsFile(`${provider.router ? 'llama' : 'endpoint'}:${provider.id}`)"
        />
        <PiProviderRow
          v-for="view in listedPiProviders"
          :key="`pi:${view.id}`"
          :view="view"
          :arrived="lastSave?.isNew === true && lastSave.providerId === view.id"
          @manage="openPage({ kind: 'piProvider', providerId: view.id })"
        />
        <ExtensionProviderRow
          v-for="view in userModels?.extensionProviders ?? []"
          :key="`extension:${view.id}`"
          :view="view"
          @view="openPage({ kind: 'extension', providerId: view.id })"
        />
      </template>
    </ul>
    <ProvidersSkeleton v-if="(listShown || hostListShown) && userModels === null" />

    <ForgeHostingGroup v-if="hostCapabilities.forgeAccounts === true" />

    <div
      v-if="page.groupShown(['damocles.explore.model'])"
      class="sm-group-head"
    >
      {{ t('settingsModal.groups.explore') }}
    </div>
    <SettingsRow id="damocles.explore.model">
      <SettingSelect
        :model-value="explore.modelValue.value"
        :options="exploreModelChoices"
        :label="t('settingsModal.rows.exploreModel.label')"
        @update:model-value="explore.setModel"
      />
      <SettingSelect
        v-if="explore.effortChoices.value.length > 0"
        :model-value="explore.effortValue.value"
        :options="explore.effortChoices.value"
        :label="t('settingsModal.rows.exploreEffort.label')"
        @update:model-value="explore.setEffort"
      />
    </SettingsRow>

    <div
      v-if="page.groupShown(['damocles.background.model', 'damocles.memory.judge'])"
      class="sm-group-head"
    >
      {{ t('settingsModal.groups.background') }}
    </div>
    <SettingsRow id="damocles.background.model">
      <template #note>
        <UserModelRoleNote
          :shown="backgroundUserModel"
          :text="t('settings.background.userModelNote')"
        />
      </template>
      <SettingSelect
        :model-value="background.modelValue.value"
        :options="backgroundModelChoices"
        :label="t('settingsModal.rows.backgroundModel.label')"
        @update:model-value="background.setModel"
      />
      <SettingSelect
        v-if="background.effortChoices.value.length > 0"
        :model-value="background.effortValue.value"
        :options="background.effortChoices.value"
        :label="t('settingsModal.rows.backgroundEffort.label')"
        @update:model-value="background.setEffort"
      />
    </SettingsRow>
    <SettingsRow id="damocles.memory.judge">
      <template #note>
        <p
          role="status"
          data-testid="memory-judge-warning"
          :class="{ 'sm-feedback sm-feedback-warning': judgeWarning }"
        >
          {{ judgeWarning }}
        </p>
        <UserModelRoleNote
          :shown="judgeUserModel"
          :text="t('settings.memoryJudge.userModelNote')"
        />
      </template>
      <SettingSelect
        :model-value="judge.modelValue.value"
        :options="judgeChoices"
        :label="t('settingsModal.rows.memoryJudge.label')"
        @update:model-value="judge.setModel"
      />
      <SettingSelect
        v-if="judge.effortChoices.value.length > 0"
        :model-value="judge.effortValue.value"
        :options="judge.effortChoices.value"
        :label="t('settingsModal.rows.memoryJudgeEffort.label')"
        @update:model-value="judge.setEffort"
      />
    </SettingsRow>
  </template>
</template>
