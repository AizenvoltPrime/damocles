<script setup lang="ts">
import { LOCAL_MCP_RELATIVE_PATH } from '@shared/types/mcp';
import type {
  McpConfigError,
  McpServerConfig,
  McpServerSource,
  McpServerStatusInfo,
  McpToolExposureScope,
  McpToolExposureSetting,
  McpToolInfo,
  McpWriteErrorInfo,
} from '@shared/types/mcp';
import type { Component } from 'vue';
import { ref, computed, nextTick, onMounted, onUnmounted, useId, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Ban, ChevronRight, CircleCheck, CircleOff, CircleX, FileX, FolderOpen, KeyRound, LoaderCircle, LogOut, Pencil, Plug, Plus,
  RefreshCw, Search, Settings, ShieldAlert, Trash2, TriangleAlert, Zap,
} from 'lucide-vue-next';
import { renderText } from '@/composables/useLocalizedText';
import OverlayShell from './OverlayShell.vue';
import OverlayHeaderAction from './OverlayHeaderAction.vue';
import SegmentedToggle, { type SegmentedOption } from './SegmentedToggle.vue';
import ToggleSwitch from './ToggleSwitch.vue';
import McpServerFormDialog from './McpServerFormDialog.vue';
import HostBadge from './HostBadge.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import type { HostColor } from '@shared/host-colors';
import { canDeleteMcpServer, canEditMcpServer, type McpCollisionServer } from './mcp-server-form-logic';

const { t, te } = useI18n();

const props = defineProps<{
  servers: McpServerStatusInfo[];
  configErrors: McpConfigError[];
  /** True between emitting a write and the extension acknowledging it. */
  mcpWriteInFlight: boolean;
  /** The extension’s reason for refusing the last write, or null. */
  mcpWriteError: McpWriteErrorInfo | null;
  mcpEnabled: boolean;
  /** True when `<ws>/.damocles/mcp.local.json` exists and git does not ignore it. */
  localMcpUnignored: boolean;
  /** Scopes a tool's exposure can be saved to here, lowest first; absent means User only. */
  toolExposureScopes?: McpToolExposureScope[];
  /** Counts applied `mcpConfigUpdate` payloads, so the panel can see a reload land. */
  configRevision: number;
  /** A remote core's host as this computer names it; core sends only each server's placement, never a host name. */
  host?: { readonly name: string; readonly color?: HostColor | undefined } | undefined;
  /** `hostSettings`: the settings overlay's host tab, the one place a remote core takes this host's MCP edits. */
  context?: 'chat' | 'hostSettings';
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'toggle', serverName: string, enabled: boolean): void;
  (e: 'toggleEnabled', enabled: boolean): void;
  (e: 'reconnect', serverName: string): void;
  (e: 'authenticate', serverName: string): void;
  (e: 'reauthenticate', serverName: string): void;
  (e: 'signOut', serverName: string): void;
  (e: 'trustProject'): void;
  (e: 'openFile', filePath: string, line: number | null): void;
  (e: 'addServer', serverName: string, config: McpServerConfig): void;
  (e: 'updateServer', serverName: string, newServerName: string | undefined, config: McpServerConfig): void;
  (e: 'deleteServer', serverName: string): void;
  (e: 'reloadConfig'): void;
  (e: 'setToolExposure', serverName: string, toolName: string, exposure: McpToolExposureSetting, scope: McpToolExposureScope): void;
  (e: 'setResourceExposure', serverName: string, exposure: McpToolExposureSetting, scope: McpToolExposureScope): void;
  (e: 'browseResources', serverName: string): void;
  (e: 'setRemoteAvailable', serverName: string, available: boolean): void;
  (e: 'openHostSettings'): void;
}>();

const host = computed(() => props.host);
const inHostSettings = computed(() => props.context === 'hostSettings');
/** A remote core's rows carry a placement, so its page is known before the host label arrives. */
const remoteCore = computed(() => host.value !== undefined || props.servers.some((server) => server.placement !== undefined));
/** A remote chat's page: its core refuses this host's MCP edits, which the settings overlay's host tab makes. */
const editsElsewhere = computed(() => remoteCore.value && !inHostSettings.value);

const TOOL_EXPOSURES: readonly { value: McpToolExposureSetting; labelKey: string; icon: Component }[] = [
  { value: 'off', labelKey: 'mcp.toolExposureOff', icon: CircleOff },
  { value: 'deferred', labelKey: 'mcp.toolExposureOn', icon: Search },
  { value: 'direct', labelKey: 'mcp.toolExposureDirect', icon: Zap },
];

const exposureOptions = computed<SegmentedOption<McpToolExposureSetting>[]>(() =>
  TOOL_EXPOSURES.map((option) => ({ value: option.value, label: t(option.labelKey), icon: option.icon, attrs: { 'data-exposure': option.value } })),
);

const exposureScopes = computed<McpToolExposureScope[]>(() => props.toolExposureScopes ?? ['user']);

/** The scope the next exposure change is written to; the first the host offers until the user picks another. */
const chosenSaveScope = ref<McpToolExposureScope>('user');
const saveScope = computed<McpToolExposureScope>(() =>
  exposureScopes.value.includes(chosenSaveScope.value) ? chosenSaveScope.value : exposureScopes.value[0] ?? 'user',
);

/** A scope or a setting's source as a label; a remote host's machine settings are named after the host. */
function exposureSourceLabel(source: McpToolExposureScope | 'config'): string {
  if (source === 'machine' && host.value) return t('mcp.toolExposureSource.machineOn', { host: host.value.name });
  return t(`mcp.toolExposureSource.${source}`);
}

const scopeOptions = computed<SegmentedOption<McpToolExposureScope>[]>(() =>
  exposureScopes.value.map((scope) => ({ value: scope, label: exposureSourceLabel(scope), attrs: { 'data-scope': scope } })),
);

/** A host's machine settings hold only its own servers' exposure, so another row's control stays read-only there. */
function exposureLocked(server: McpServerStatusInfo): boolean {
  return editsElsewhere.value || (saveScope.value === 'machine' && server.placement !== 'host');
}

function handleToolExposure(server: McpServerStatusInfo, tool: McpToolInfo, value: McpToolExposureSetting): void {
  if (value === (tool.exposure ?? 'deferred')) return;
  emit('setToolExposure', server.name, tool.name, value, saveScope.value);
}

function handleResourceExposure(server: McpServerStatusInfo, value: McpToolExposureSetting): void {
  if (value === (server.resourceExposure ?? 'deferred')) return;
  emit('setResourceExposure', server.name, value, saveScope.value);
}

/** The indicator is mixed into the opaque card under it, since a translucent one would show its seams. */
function exposureIndicator(exposure: McpToolExposureSetting | undefined): string {
  return (exposure ?? 'deferred') === 'off'
    ? '[--tone:color-mix(in_srgb,var(--d-text)_9%,var(--d-card))]'
    : '[--tone:color-mix(in_srgb,var(--d-accent-fill)_16%,var(--d-card))]';
}

/** A server the host resolved a resource exposure for, unless it is known to offer no resources. */
function showsResources(server: McpServerStatusInfo): boolean {
  return server.resourceExposure !== undefined && server.hasResources !== false;
}

function hasRows(server: McpServerStatusInfo): boolean {
  return (server.tools?.length ?? 0) > 0 || showsResources(server);
}

const hasUntrustedServers = computed(() => props.servers.some((s) => s.untrusted === true));
const hasExposureRows = computed(() => props.servers.some(hasRows));

/**
 * How long Reload config stays disabled with no answer. `mcpReloadConfig` carries no requestId, so a
 * reply lost to a host-side throw would otherwise disable the button for the life of the webview.
 * Ten seconds clears the slowest plausible reload, five config reads plus a `git status` on a
 * virtualised filesystem, and still gives the user the button back inside one attention span.
 */
const RELOAD_TIMEOUT_MS = 10_000;

/** True between a clicked reload and the config update that answers it. */
const reloadInFlight = ref(false);
let reloadTimer: ReturnType<typeof setTimeout> | null = null;

function endReload(): void {
  reloadInFlight.value = false;
  if (reloadTimer !== null) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
}

function handleReloadClick(): void {
  endReload();
  reloadInFlight.value = true;
  reloadTimer = setTimeout(endReload, RELOAD_TIMEOUT_MS);
  emit('reloadConfig');
}

watch(() => props.configRevision, endReload);

/**
 * Re-read the config when the panel opens (it mounts on open), so an edit made to `.gitignore` while the
 * extension was not running does not leave a stale warning on screen. Only the click path raises
 * `reloadInFlight`, so this cannot strand the button.
 */
onMounted(() => emit('reloadConfig'));

const expandedServers = ref<Set<string>>(new Set());

/** True while the add/edit form is open; `editingName` is null for an add. */
const formOpen = ref(false);
const editingName = ref<string | null>(null);
const editingConfig = ref<McpServerConfig | null>(null);

/**
 * Whether `~/.damocles/mcp.json` itself is unusable. Every write is a read-modify-write of that file,
 * so while it cannot be parsed no Add, Edit or Delete can succeed — and the inline collision check is
 * blind, because it runs against the merged list, which currently holds none of that file’s servers.
 * Offering the actions anyway would mean the user fills in a whole form to be told it was never going
 * to work. The notice above already says which file and which line.
 */
const damoclesConfigBroken = computed(() =>
  props.configErrors.some((error) => /[/\\]\.damocles[/\\]mcp\.json$/.test(error.path)),
);

/** The server awaiting delete confirmation. Delete is never emitted without passing through here. */
const pendingDeleteName = ref<string | null>(null);

function openAddForm(): void {
  editingName.value = null;
  editingConfig.value = null;
  formOpen.value = true;
}

function openEditForm(server: McpServerStatusInfo): void {
  if (!canEditMcpServer(server)) return;
  editingName.value = server.name;
  editingConfig.value = server.editableConfig ?? null;
  formOpen.value = true;
}

/**
 * Only the visibility flag is cleared. The form reads `editingName`/`editingConfig` when it mounts;
 * clearing them here instead mutates it while its exit transition plays, so the just-saved name
 * starts colliding with itself and the overlay flashes “Add MCP server” on its way off screen.
 */
function closeForm(): void {
  formOpen.value = false;
}

/**
 * Send the write and leave the form open. It closes only when `mcpWriteInFlight` goes false with no
 * `mcpWriteError` — i.e. when the extension confirms the write landed. Closing here instead would
 * discard everything the user typed on any rejection the webview could not predict.
 */
function handleFormSave(serverName: string, config: McpServerConfig): void {
  const original = editingName.value;
  if (original === null) {
    emit('addServer', serverName, config);
  } else {
    emit('updateServer', original, serverName === original ? undefined : serverName, config);
  }
}

/** Each row by server name; the inline delete confirmation replaces a row's controls, so focus is placed by hand around it. */
const rowElements = new Map<string, HTMLElement>();
let deleteCancelButton: HTMLElement | null = null;
const addServerAction = useTemplateRef('addServerAction');

function setRowElement(name: string, el: unknown): void {
  if (el instanceof HTMLElement) rowElements.set(name, el);
  else rowElements.delete(name);
}

function setDeleteCancelButton(el: unknown): void {
  deleteCancelButton = el instanceof HTMLElement ? el : null;
}

/** A confirmed delete until its write settles: the server's name and row index. */
let deleting: { name: string; index: number } | null = null;

/** Once a delete lands, focus moves to the row that took the deleted one's place. */
async function focusAfterDelete({ name, index }: { name: string; index: number }): Promise<void> {
  if (props.servers.some((server) => server.name === name)) return;
  await nextTick();
  const next = props.servers[Math.min(index, props.servers.length - 1)];
  (next ? rowElements.get(next.name) : addServerAction.value?.$el as HTMLElement | undefined)?.focus();
}

// The host posts the config update before the write's result, so the list is current when this runs.
watch(
  () => props.mcpWriteInFlight,
  (inFlight, wasInFlight) => {
    if (!wasInFlight || inFlight) return;
    if (props.mcpWriteError === null) closeForm();
    if (deleting !== null) void focusAfterDelete(deleting);
    deleting = null;
  },
);

async function requestDelete(server: McpServerStatusInfo): Promise<void> {
  if (!canDeleteMcpServer(server)) return;
  pendingDeleteName.value = server.name;
  await nextTick();
  deleteCancelButton?.focus();
}

/** Returns focus to the Delete button that opened the confirmation. */
async function cancelDelete(): Promise<void> {
  const name = pendingDeleteName.value;
  pendingDeleteName.value = null;
  await nextTick();
  if (name !== null) rowElements.get(name)?.querySelector<HTMLElement>('[data-row-action="delete"]')?.focus();
}

/** Escape, the scrim and the X first back out of an open delete confirmation. */
function handleClose(): void {
  if (pendingDeleteName.value !== null) void cancelDelete();
  else emit('close');
}

async function confirmDelete(): Promise<void> {
  const name = pendingDeleteName.value;
  if (name === null) return;
  deleting = { name, index: props.servers.findIndex((server) => server.name === name) };
  emit('deleteServer', name);
  pendingDeleteName.value = null;
  await nextTick();
  rowElements.get(name)?.focus();
}

function toggleExpanded(serverName: string): void {
  const next = new Set(expandedServers.value);
  if (next.has(serverName)) {
    next.delete(serverName);
  } else {
    next.add(serverName);
  }
  expandedServers.value = next;
}

onUnmounted(endReload);

function getStatusIcon(status: McpServerStatusInfo['status']): Component {
  switch (status) {
    case 'connected':
      return CircleCheck;
    case 'failed':
      return CircleX;
    case 'needs-auth':
      return KeyRound;
    case 'pending':
      return LoaderCircle;
    case 'idle':
      return Settings;
    case 'disabled':
      return Ban;
    default:
      return Settings;
  }
}

function getStatusLabel(status: McpServerStatusInfo['status']): string {
  switch (status) {
    case 'connected':
      return t('mcp.connected');
    case 'failed':
      return t('mcp.failed');
    case 'needs-auth':
      return t('mcp.needsAuth');
    case 'pending':
      return t('mcp.pending');
    case 'idle':
      return t('mcp.ready');
    case 'disabled':
      return t('mcp.disabled');
    default:
      return t('mcp.unknown');
  }
}

/** The status colour: `icon` the tone as a text class, `chip` its `.d-tone-*` class (style.css), from which the badge tints its fill and border. */
function getStatusClass(status: McpServerStatusInfo['status']): { icon: string; chip: string } {
  switch (status) {
    case 'connected':
      return { icon: 'text-(--d-success)', chip: 'd-tone-success' };
    case 'failed':
      return { icon: 'text-(--d-danger)', chip: 'd-tone-danger' };
    case 'needs-auth':
      return { icon: 'text-(--d-warning)', chip: 'd-tone-warning' };
    case 'pending':
      return { icon: 'text-(--d-accent)', chip: 'd-tone-accent' };
    default:
      return { icon: 'text-(--d-muted)', chip: 'd-tone-muted' };
  }
}

/**
 * Provenance badge label per source. Every source is labelled, including the read-only ones: only
 * `damocles` servers carry edit and delete buttons, so without a badge the missing buttons on every
 * other row would look arbitrary. Keyed by the full `McpServerSource` union so a new source cannot
 * ship unbadged without failing to compile here.
 */
const SOURCE_LABEL_KEYS: Record<McpServerSource, string> = {
  relayed: 'mcp.fromRelayed',
  workspace: 'mcp.fromWorkspace',
  damocles: 'mcp.fromDamocles',
  claude: 'mcp.fromClaudeCode',
  codex: 'mcp.fromCodex',
  'claude-local': 'mcp.fromClaudeLocal',
  'damocles-local': 'mcp.fromDamoclesLocal',
  pi: 'mcp.fromPi',
  'pi-project': 'mcp.fromPiProject',
};

/** `source` is optional on the wire, and a server that arrived without one carries no badge. */
function getSourceLabel(source: McpServerStatusInfo['source']): string | null {
  if (source === undefined) return null;
  return t(SOURCE_LABEL_KEYS[source]);
}

function isServerSource(value: string): value is McpServerSource {
  return Object.hasOwn(SOURCE_LABEL_KEYS, value);
}

/**
 * The row's error, translated by code. `error` is the host's English fallback for a row without a
 * code. `insufficientScope` arrives on a needs-auth row, so a coded needs-auth row shows it too.
 */
function getServerErrorText(server: McpServerStatusInfo): string | null {
  const info = server.errorInfo;
  if (info && (server.status === 'failed' || server.status === 'needs-auth')) {
    const params = { ...info.params };
    if (params.keptSource !== undefined && isServerSource(params.keptSource)) {
      params.keptSource = t(SOURCE_LABEL_KEYS[params.keptSource]);
    }
    return t(`mcp.serverErrors.${info.code}`, params);
  }
  if (server.status === 'failed' && server.error) return renderText(server.error);
  return null;
}

/** Rows whose stderr tail is expanded. The tail is host-sanitized text and renders only as text. */
const expandedStderr = ref<Set<string>>(new Set());

function toggleStderr(serverName: string): void {
  const next = new Set(expandedStderr.value);
  if (next.has(serverName)) next.delete(serverName);
  else next.add(serverName);
  expandedStderr.value = next;
}

const panelId = useId();

/** A contextual button on a server row. */
interface ServerRowAction {
  key: string;
  label: string;
  icon: Component;
  class: string;
  run: () => void;
}

/**
 * A row's actions as data rather than a run of sibling `v-if`s. A row carries up to five of them, so they
 * render on their own line; deriving them here is what lets that line know whether it has anything to
 * show without restating every button's condition.
 */
function buildRowActions(server: McpServerStatusInfo): ServerRowAction[] {
  const actions: ServerRowAction[] = [];
  // A server's connection is the chat's, so the settings overlay offers only its definition's edits.
  const connection = !inHostSettings.value;
  if (connection && server.status === 'needs-auth') {
    actions.push({
      key: 'authenticate',
      icon: KeyRound,
      label: t('mcp.authenticate'),
      class: 'text-(--d-warning)',
      run: () => emit('authenticate', server.name),
    });
  }
  if (connection && server.status === 'failed') {
    actions.push({
      key: 'reconnect',
      icon: RefreshCw,
      label: t('mcp.reconnect'),
      class: 'text-(--d-danger)',
      run: () => emit('reconnect', server.name),
    });
  }
  if (connection && server.supportsOAuth && server.status === 'connected') {
    actions.push({
      key: 'reauthenticate',
      icon: KeyRound,
      label: t('mcp.reauthenticate'),
      class: 'text-(--d-warning)',
      run: () => emit('reauthenticate', server.name),
    });
    actions.push({
      key: 'signOut',
      icon: LogOut,
      label: t('mcp.signOut'),
      class: 'text-(--d-muted)',
      run: () => emit('signOut', server.name),
    });
  }
  // VS Code's BrowseResourcesAction: shown while the capability is unknown too, and opening the picker connects the server.
  if (connection && server.enabled && server.untrusted !== true && props.mcpEnabled && server.hasResources !== false) {
    actions.push({
      key: 'browseResources',
      icon: FolderOpen,
      label: t('mcp.browseResources'),
      class: 'text-(--d-accent)',
      run: () => emit('browseResources', server.name),
    });
  }
  // Withheld while `~/.damocles/mcp.json` is unusable: every write reads that file first, so none of
  // these can succeed until it parses again.
  if (canEditMcpServer(server) && !damoclesConfigBroken.value && !editsElsewhere.value) {
    actions.push({
      key: 'edit',
      icon: Pencil,
      label: t('mcp.editServer'),
      class: 'text-(--d-muted)',
      run: () => openEditForm(server),
    });
  }
  if (canDeleteMcpServer(server) && !damoclesConfigBroken.value && !editsElsewhere.value) {
    actions.push({
      key: 'delete',
      icon: Trash2,
      label: t('mcp.deleteServer'),
      class: 'text-(--d-muted)',
      run: () => void requestDelete(server),
    });
  }
  return actions;
}

const rows = computed(() => props.servers.map((server) => ({ server, actions: buildRowActions(server), placement: placementChip(server) })));

/** How many config sources the merged list draws on, named in the master switch's description; only a remote chat's core relays. */
const sourceCount = computed(() => Object.keys(SOURCE_LABEL_KEYS).length - (host.value ? 0 : 1));

/** A remote core's placement as a chip; the host chip waits for this page's host label, since core never names the host. */
function placementChip(server: McpServerStatusInfo): { label: string; title: string; color?: HostColor; host?: true } | undefined {
  if (server.placement === 'client') return { label: t('mcp.placement.client'), title: t('mcp.placement.clientTitle') };
  if (server.placement === 'project') return { label: t('mcp.placement.project'), title: t('mcp.placement.projectTitle') };
  const label = host.value;
  if (server.placement !== 'host' || !label) return undefined;
  return { label: label.name, title: t('mcp.placement.hostTitle', { host: label.name }), ...(label.color ? { color: label.color } : {}), host: true };
}

function toolsSummary(server: McpServerStatusInfo): string {
  const tools = server.tools ?? [];
  if (tools.length === 0 && server.status === 'needs-auth') return t('overlays.mcp.authToLoadTools');
  if (tools.length === 0) return showsResources(server) ? t('overlays.mcp.resourcesNoTools') : t('overlays.mcp.noTools');
  const direct = tools.filter((tool) => tool.exposure === 'direct').length;
  const off = tools.filter((tool) => tool.exposure === 'off').length;
  const unavailable = tools.filter((tool) => tool.unavailable).length;
  return [
    t('mcp.tools', { n: tools.length }, tools.length),
    direct > 0 ? t('overlays.mcp.alwaysLoadedCount', { n: direct }) : null,
    off > 0 ? t('overlays.mcp.offCount', { n: off }) : null,
    unavailable > 0 ? t('overlays.mcp.unavailableCount', { n: unavailable }) : null,
  ].filter(Boolean).join(' · ');
}

function availableSummary(server: McpServerStatusInfo): string {
  const tools = server.tools ?? [];
  return t('overlays.mcp.available', { n: tools.filter((tool) => !tool.unavailable && tool.exposure !== 'off').length, total: tools.length });
}

function unavailableReason(tool: McpToolInfo): string {
  const key = `mcp.toolUnavailableReason.${tool.unavailable}`;
  return te(key) ? t(key) : t('mcp.toolUnavailable');
}

function expanderLabel(server: McpServerStatusInfo): string {
  const shown = expandedServers.value.has(server.name);
  if (!showsResources(server)) return shown ? t('overlays.mcp.hideTools') : t('overlays.mcp.showTools');
  if ((server.tools?.length ?? 0) === 0) return shown ? t('overlays.mcp.hideResources') : t('overlays.mcp.showResources');
  return shown ? t('overlays.mcp.hideToolsAndResources') : t('overlays.mcp.showToolsAndResources');
}

/**
 * Just the three fields the form's collision check reads. `McpServerStatusInfo` also carries
 * `editableConfig`, whose `env`/`headers` values may be live credentials — there is no reason to hand
 * the whole list, secrets included, to a component that only compares names.
 *
 * `untrusted` decides whether an entry outranks `~/.damocles/mcp.json`, so dropping it here is what
 * made the form claim a precedence the host does not grant. Both optionals are spread conditionally
 * because `exactOptionalPropertyTypes` separates an absent key from a present `undefined` one.
 */
const collisionServers = computed<McpCollisionServer[]>(() =>
  props.servers.map((server) => ({
    name: server.name,
    ...(server.source === undefined ? {} : { source: server.source }),
    ...(server.untrusted === undefined ? {} : { untrusted: server.untrusted }),
  })),
);
</script>

<template>
  <OverlayShell
    :title="inHostSettings && host ? t('mcp.hostSettings.title', { host: host.name }) : t('mcp.title')"
    :subtitle="inHostSettings && host ? t('mcp.hostSettings.subtitle', { host: host.name }) : t('mcp.description')"
    :icon="Plug"
    data-testid="mcp-panel"
    @close="handleClose"
  >
    <template #header-actions>
      <!-- `~/.claude.json` is deliberately unwatched, so a server added with `claude mcp add` stays invisible until the config is re-read. -->
      <OverlayHeaderAction
        :label="reloadInFlight ? t('overlays.mcp.reloading') : t('mcp.reloadConfig')"
        :title="t('mcp.reloadConfigTitle')"
        :icon="RefreshCw"
        :busy="reloadInFlight"
        :disabled="reloadInFlight"
        data-testid="mcp-reload"
        @click="handleReloadClick"
      />
      <OverlayHeaderAction
        v-if="!editsElsewhere"
        ref="addServerAction"
        :label="t('mcp.addServer')"
        :title="damoclesConfigBroken ? t('mcp.addServerBlocked') : t('mcp.addServer')"
        :icon="Plus"
        primary
        :disabled="damoclesConfigBroken"
        data-testid="mcp-add-server"
        @click="openAddForm"
      />
    </template>

    <div class="flex flex-col gap-2.5 px-4 pt-3 pb-4.5 text-13">
      <div class="flex items-center gap-2.5 rounded-xl border border-(--d-border) bg-(--d-card) px-3 py-2.5">
        <div class="min-w-0 flex-1">
          <div class="font-semibold">
            {{ t('mcp.masterToggle') }}
          </div>
          <div class="text-11.5 text-(--d-muted) text-pretty">
            {{ t('overlays.mcp.sources', { n: sourceCount }) }}
          </div>
        </div>
        <ToggleSwitch
          size="md"
          :checked="mcpEnabled"
          :disabled="editsElsewhere"
          :aria-label="t('mcp.masterToggle')"
          data-testid="mcp-master-toggle"
          @update:checked="(checked: boolean) => emit('toggleEnabled', checked)"
        />
      </div>

      <!-- A remote chat's core refuses this host's MCP edits from the page; the settings overlay's host tab makes them. -->
      <div
        v-if="editsElsewhere && host"
        class="flex items-center gap-2.5 rounded-10 border border-(--d-border) bg-(--d-panel) px-3 py-2.25 text-xs text-(--d-muted)"
        data-testid="mcp-host-settings-note"
      >
        <Settings
          class="size-3.5 flex-none text-(--d-faint)"
          aria-hidden="true"
        />
        <span class="min-w-0 flex-1 text-pretty">{{ t('mcp.hostSettings.note', { host: host.name }) }}</span>
        <Button
          type="button"
          variant="ghost"
          class="d-press h-6.5 flex-none rounded-7 px-2.25 text-11.5 font-semibold text-(--d-accent-text) hover:bg-(--d-hover) hover:text-(--d-accent-text)"
          data-testid="mcp-open-host-settings"
          @click="emit('openHostSettings')"
        >
          {{ t('mcp.hostSettings.open') }}
        </Button>
      </div>

      <div
        v-if="!mcpEnabled"
        class="rounded-10 border border-(--d-border) bg-(--d-panel) px-3 py-2.25 text-xs text-(--d-muted)"
      >
        {{ t('mcp.disabledNotice') }}
      </div>

      <!-- A config file that exists but does not parse: without this its servers vanish, which reads as data loss. -->
      <div
        v-for="configError in configErrors"
        :key="`${configError.path}:${configError.line ?? 0}`"
        class="flex gap-2.5 rounded-10 border border-[color-mix(in_srgb,var(--d-danger-fill)_30%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_8%,transparent)] px-3 py-2.5 text-xs"
      >
        <FileX
          class="size-3.5 mt-0.5 flex-none text-(--d-danger)"
          aria-hidden="true"
        />
        <div class="flex min-w-0 flex-1 flex-col gap-0.75">
          <div class="font-semibold text-(--d-danger-text)">
            {{ t('mcp.configErrorTitle') }}
          </div>
          <div class="font-mono text-11.5 break-all">
            {{ configError.displayPath }}
          </div>
          <div class="text-(--d-muted) text-pretty">
            {{
              configError.kind === 'unreadable'
                ? t('mcp.configErrorUnreadable')
                : configError.line !== null && configError.column !== null
                  ? t('mcp.configErrorAt', { line: configError.line, column: configError.column })
                  : t('mcp.configErrorUnknown')
            }}
          </div>
        </div>
        <button
          v-if="!inHostSettings"
          type="button"
          class="flex-none self-end whitespace-nowrap rounded-7 px-2.25 py-1 text-11.5 font-semibold text-(--d-danger-text) transition-colors hover:bg-[color-mix(in_srgb,var(--d-danger-fill)_12%,transparent)]"
          @click="emit('openFile', configError.path, configError.line)"
        >
          {{ t('mcp.configErrorOpen') }}
        </button>
      </div>

      <!-- `.damocles/mcp.local.json` holds credentials in the working tree; Damocles never edits `.gitignore` itself. -->
      <div
        v-if="localMcpUnignored"
        role="alert"
        class="flex gap-2.5 rounded-10 border border-[color-mix(in_srgb,var(--d-danger-fill)_30%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_8%,transparent)] px-3 py-2.5 text-xs"
      >
        <TriangleAlert
          class="size-3.5 mt-0.5 flex-none text-(--d-danger)"
          aria-hidden="true"
        />
        <div class="flex min-w-0 flex-1 flex-col gap-0.75">
          <div class="font-semibold text-(--d-danger-text)">
            {{ t('mcp.localMcpUnignoredTitle') }}
          </div>
          <div class="text-(--d-muted) text-pretty">
            {{ t('mcp.localMcpUnignored', { line: LOCAL_MCP_RELATIVE_PATH }) }}
          </div>
        </div>
      </div>

      <div
        v-if="hasUntrustedServers"
        class="flex items-center gap-2.5 rounded-10 bg-[color-mix(in_srgb,var(--d-warning-fill)_10%,transparent)] px-3 py-2.25 text-xs text-(--d-warning-text)"
      >
        <ShieldAlert
          class="size-3.5 flex-none"
          aria-hidden="true"
        />
        <span class="flex-1 text-pretty">{{ t('mcp.untrustedNotice') }}</span>
        <button
          v-if="!inHostSettings"
          type="button"
          class="flex-none font-semibold underline"
          @click="emit('trustProject')"
        >
          {{ t('mcp.trustWorkspace') }}
        </button>
      </div>

      <div
        v-if="servers.length === 0"
        class="flex flex-col items-center gap-1 py-8 text-center"
      >
        <Plug
          class="size-5.5 mb-1 text-(--d-faint)"
          aria-hidden="true"
        />
        <p class="text-(--d-muted)">
          {{ t('mcp.noServers') }}
        </p>
        <p class="text-xs text-(--d-faint)">
          {{ t('mcp.addServers') }}
        </p>
      </div>

      <div
        v-else
        class="flex flex-col gap-2.5 transition-opacity duration-200"
        :class="!mcpEnabled && 'pointer-events-none opacity-50'"
        :inert="!mcpEnabled"
      >
        <!-- One choice for the whole panel: it applies to the next exposure change of any tool or Resources row. -->
        <div
          v-if="hasExposureRows && !editsElsewhere"
          class="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border border-(--d-border) bg-(--d-panel) py-1.5 pr-2 pl-2.5 text-11 text-(--d-faint)"
        >
          <span :id="`${panelId}-save-to`">{{ t('mcp.toolExposureSaveTo') }}</span>
          <SegmentedToggle
            :model-value="saveScope"
            :options="scopeOptions"
            indicator-class="[--tone:var(--d-card)]"
            class="bg-(--d-hover)"
            data-testid="mcp-tool-exposure-scope"
            :aria-labelledby="`${panelId}-save-to`"
            @update:model-value="(scope: McpToolExposureScope) => (chosenSaveScope = scope)"
          />
        </div>

        <div
          v-for="({ server, actions, placement }, rowIndex) in rows"
          :ref="(el) => setRowElement(server.name, el)"
          :key="server.name"
          tabindex="-1"
          class="overflow-hidden rounded-xl border bg-(--d-card) transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--d-accent-fill)"
          :class="pendingDeleteName === server.name ? 'border-[color-mix(in_srgb,var(--d-danger-fill)_45%,transparent)]' : 'border-(--d-border)'"
          data-testid="mcp-server-row"
        >
          <div
            v-if="pendingDeleteName === server.name"
            role="alertdialog"
            :aria-labelledby="`${panelId}-delete-${rowIndex}`"
            class="flex flex-col gap-2 bg-[color-mix(in_srgb,var(--d-danger-fill)_6%,transparent)] p-3"
          >
            <div
              :id="`${panelId}-delete-${rowIndex}`"
              class="flex items-center gap-2 font-semibold"
            >
              <TriangleAlert
                class="size-3.75 text-(--d-danger)"
                aria-hidden="true"
              />{{ t('mcp.deleteConfirmTitle') }}
            </div>
            <div class="text-xs text-(--d-muted) text-pretty">
              {{ t('mcp.deleteConfirmWarning', { name: server.name }) }}
            </div>
            <div class="flex justify-end gap-1.5">
              <button
                :ref="setDeleteCancelButton"
                type="button"
                class="d-press flex h-7 items-center rounded-lg px-3 text-xs transition-colors hover:bg-(--d-hover)"
                @click="cancelDelete"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                type="button"
                class="d-press flex h-7 items-center gap-1.5 rounded-lg bg-(--d-danger-fill) px-3 text-xs font-semibold text-(--d-on-danger)"
                @click="confirmDelete"
              >
                <Trash2
                  class="size-3"
                  aria-hidden="true"
                />{{ t('common.delete') }}
              </button>
            </div>
          </div>

          <template v-else>
            <div class="flex items-center gap-2.25 px-3 pt-2.5">
              <button
                type="button"
                class="flex flex-none rounded-sm text-(--d-faint) transition-colors enabled:hover:text-(--d-text) disabled:opacity-35"
                :disabled="!hasRows(server)"
                :aria-expanded="expandedServers.has(server.name)"
                :aria-controls="`${panelId}-tools-${rowIndex}`"
                :aria-label="expanderLabel(server)"
                @click="toggleExpanded(server.name)"
              >
                <ChevronRight
                  class="size-3.25 transition-transform duration-200"
                  :class="expandedServers.has(server.name) && 'rotate-90'"
                  aria-hidden="true"
                />
              </button>
              <component
                :is="getStatusIcon(server.status)"
                class="size-3.75 flex-none"
                :class="[getStatusClass(server.status).icon, server.status === 'pending' && 'd-spinning']"
                aria-hidden="true"
              />
              <div class="flex min-w-0 flex-1 flex-wrap items-center gap-1.75">
                <span
                  class="min-w-0 font-mono text-12.5 font-semibold break-all"
                  :class="!server.enabled && 'opacity-50'"
                >{{ server.displayName ?? server.name }}</span>
                <HostBadge
                  v-if="placement?.host"
                  :name="placement.label"
                  :title="placement.title"
                  :color="placement.color"
                  data-testid="mcp-server-placement"
                  :data-placement="server.placement"
                />
                <Badge
                  v-else-if="placement"
                  as="span"
                  variant="tone"
                  class="d-tone-muted inline-flex h-4.5 shrink-0 border-0 bg-(--tone)/15 px-1.5 align-middle text-10 font-semibold whitespace-nowrap"
                  :title="placement.title"
                  data-testid="mcp-server-placement"
                  :data-placement="server.placement"
                >
                  {{ placement.label }}
                </Badge>
                <span
                  v-if="getSourceLabel(server.source)"
                  class="whitespace-nowrap rounded-full border border-(--d-border) bg-(--d-hover) px-1.75 text-10/4 text-(--d-faint-text)"
                >{{ getSourceLabel(server.source) }}</span>
              </div>
              <span
                class="flex-none whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--tone,currentColor)_30%,transparent)] bg-[color-mix(in_srgb,var(--tone,currentColor)_13%,transparent)] px-2 py-px text-10.5 font-medium"
                :class="getStatusClass(server.status).chip"
              >{{ getStatusLabel(server.status) }}</span>
              <ToggleSwitch
                :checked="server.enabled"
                :aria-label="t('mcp.toggleServer', { name: server.displayName ?? server.name })"
                @update:checked="(checked: boolean) => emit('toggle', server.name, checked)"
              />
            </div>

            <div class="flex flex-col gap-1 pt-1 pr-3 pb-2.5 pl-11.5 text-11.5">
              <p
                v-if="server.description"
                data-testid="mcp-server-description"
                class="text-(--d-muted) text-pretty wrap-break-word"
              >
                {{ server.description }}
              </p>
              <div class="flex flex-wrap gap-x-2.5 gap-y-0.5 text-(--d-faint)">
                <button
                  v-if="hasRows(server)"
                  type="button"
                  class="transition-colors hover:text-(--d-text)"
                  :aria-expanded="expandedServers.has(server.name)"
                  :aria-controls="`${panelId}-tools-${rowIndex}`"
                  @click="toggleExpanded(server.name)"
                >
                  {{ toolsSummary(server) }}
                </button>
                <span v-else>{{ toolsSummary(server) }}</span>
                <span
                  v-if="server.serverInfo"
                  class="font-mono text-11"
                >{{ server.serverInfo.name }} v{{ server.serverInfo.version }}</span>
              </div>
              <p
                v-if="getServerErrorText(server)"
                data-testid="mcp-server-error"
                class="text-pretty wrap-break-word"
                :class="server.status === 'needs-auth' ? 'text-(--d-warning)' : 'text-(--d-danger)'"
              >
                {{ getServerErrorText(server) }}
              </p>
              <div
                v-if="server.status === 'failed' && server.stderrTail"
                class="flex flex-col gap-1"
              >
                <button
                  type="button"
                  class="-ml-1 flex items-center gap-1 self-start rounded-5 px-1 py-0.5 text-(--d-muted) transition-colors hover:bg-(--d-hover) hover:text-(--d-text)"
                  data-testid="mcp-server-stderr-toggle"
                  :aria-expanded="expandedStderr.has(server.name)"
                  :aria-controls="`${panelId}-stderr-${rowIndex}`"
                  @click="toggleStderr(server.name)"
                >
                  <ChevronRight
                    class="size-2.75 transition-transform duration-200"
                    :class="expandedStderr.has(server.name) && 'rotate-90'"
                    aria-hidden="true"
                  />
                  {{ t('mcp.serverOutput') }}
                </button>
                <div
                  v-show="expandedStderr.has(server.name)"
                  :id="`${panelId}-stderr-${rowIndex}`"
                  data-testid="mcp-server-stderr"
                  class="max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word rounded-7 border border-(--d-border) bg-(--d-code) px-2.25 py-1.75 font-mono text-11 leading-[1.55] text-(--d-muted)"
                >
                  <span>{{ server.stderrTail }}</span>
                </div>
              </div>
              <p
                v-if="canDeleteMcpServer(server) && !canEditMcpServer(server) && !editsElsewhere"
                class="text-(--d-faint) text-pretty"
              >
                {{ t('mcp.notFormEditable') }}
              </p>
              <p
                v-if="server.source === 'relayed'"
                class="text-(--d-faint) text-pretty"
                data-testid="mcp-relayed-note"
              >
                {{ t('mcp.relayedReadOnly') }}
              </p>
              <div
                v-if="server.remoteAvailable !== undefined"
                class="mt-0.5 flex items-center gap-2"
                data-testid="mcp-remote-available"
              >
                <Label
                  :for="`${panelId}-remote-${rowIndex}`"
                  class="block min-w-0 flex-1 cursor-pointer text-11.5/normal font-normal text-(--d-muted) text-pretty select-auto"
                  :title="t('mcp.remoteAvailableTitle')"
                >{{ t('mcp.remoteAvailable') }}</Label>
                <ToggleSwitch
                  :id="`${panelId}-remote-${rowIndex}`"
                  :checked="server.remoteAvailable"
                  :aria-label="t('mcp.remoteAvailableLabel', { name: server.displayName ?? server.name })"
                  :title="t('mcp.remoteAvailableTitle')"
                  data-testid="mcp-remote-available-toggle"
                  @update:checked="(checked: boolean) => emit('setRemoteAvailable', server.name, checked)"
                />
              </div>
              <div
                v-if="actions.length > 0"
                class="mt-0.5 flex flex-wrap justify-end gap-1"
              >
                <button
                  v-for="action in actions"
                  :key="action.key"
                  type="button"
                  class="d-press flex h-6 items-center gap-1.25 whitespace-nowrap rounded-7 px-2.25 text-11.5 font-medium transition-colors hover:bg-(--d-hover)"
                  :class="action.class"
                  :data-row-action="action.key"
                  @click="action.run()"
                >
                  <component
                    :is="action.icon"
                    class="size-2.75"
                    aria-hidden="true"
                  />{{ action.label }}
                </button>
              </div>
            </div>

            <Transition name="t-fade">
              <div
                v-if="hasRows(server) && expandedServers.has(server.name)"
                :id="`${panelId}-tools-${rowIndex}`"
                class="mx-3 mb-3 overflow-hidden rounded-lg border border-(--d-border) @min-[35rem]/overlay:ml-11.5"
              >
                <div
                  v-if="(server.tools?.length ?? 0) > 0"
                  class="flex items-center bg-(--d-panel) py-1.5 pr-2 pl-2.5 text-11 text-(--d-faint)"
                >
                  <span class="flex-1" />
                  <span class="whitespace-nowrap">{{ availableSummary(server) }}</span>
                </div>
                <div
                  v-if="showsResources(server)"
                  class="flex flex-col gap-1.25 border-(--d-border) px-2.5 py-2 not-first:border-t"
                  data-testid="mcp-resources-row"
                >
                  <div
                    class="flex min-w-0 flex-wrap items-center gap-1.5 transition-opacity duration-200"
                    :class="server.resourceExposure === 'off' && 'opacity-55'"
                  >
                    <span
                      class="text-11.5 font-medium"
                      :class="server.resourceExposure === 'off' && 'line-through'"
                    >{{ t('mcp.resources') }}</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <SegmentedToggle
                      :model-value="server.resourceExposure ?? 'deferred'"
                      :options="exposureOptions"
                      :indicator-class="exposureIndicator(server.resourceExposure)"
                      :selected-class="server.resourceExposure === 'off' ? 'text-(--d-text)' : 'text-(--d-accent-text)'"
                      class="border border-(--d-border)"
                      :disabled="exposureLocked(server)"
                      data-testid="mcp-resource-exposure"
                      :aria-label="t('mcp.resourceExposureLabel', { name: server.displayName ?? server.name })"
                      :title="t('mcp.resourceExposureTooltip')"
                      @update:model-value="(value: McpToolExposureSetting) => handleResourceExposure(server, value)"
                    />
                    <span
                      data-testid="mcp-resource-exposure-source"
                      class="rounded-full border border-(--d-border) bg-(--d-hover) px-1.75 text-10/4 text-(--d-faint-text)"
                      :title="t('mcp.toolExposureSourceTitle', { source: exposureSourceLabel(server.resourceExposureSource ?? 'config') })"
                    >{{ exposureSourceLabel(server.resourceExposureSource ?? 'config') }}</span>
                  </div>
                  <p class="text-11 text-(--d-faint) text-pretty">
                    {{ t('mcp.resourcesDescription') }}
                  </p>
                </div>
                <div
                  v-for="tool in server.tools"
                  :key="tool.name"
                  class="flex flex-col gap-1.25 border-t border-(--d-border) px-2.5 py-2"
                  data-testid="mcp-tool-row"
                >
                  <div
                    class="flex min-w-0 flex-wrap items-center gap-1.5 transition-opacity duration-200"
                    :class="(tool.unavailable || tool.exposure === 'off') && 'opacity-55'"
                  >
                    <span
                      class="font-mono text-11.5 break-all"
                      :class="!tool.unavailable && tool.exposure === 'off' && 'line-through'"
                    >{{ tool.name }}</span>
                    <span
                      v-if="tool.unavailable"
                      data-testid="mcp-tool-unavailable"
                      class="flex-none rounded-full border border-(--d-border) bg-(--d-hover) px-1.5 text-10/4 text-(--d-faint-text)"
                    >{{ t('mcp.toolUnavailable') }}</span>
                    <span
                      v-if="tool.annotations?.readOnly"
                      class="flex-none rounded-full border border-[color-mix(in_srgb,var(--tone,currentColor)_30%,transparent)] bg-[color-mix(in_srgb,var(--tone,currentColor)_13%,transparent)] px-1.5 text-10/4 d-tone-success"
                    >{{ t('mcp.toolReadOnly') }}</span>
                    <span
                      v-if="tool.annotations?.destructive"
                      class="flex-none rounded-full border border-[color-mix(in_srgb,var(--tone,currentColor)_30%,transparent)] bg-[color-mix(in_srgb,var(--tone,currentColor)_13%,transparent)] px-1.5 text-10/4 d-tone-danger"
                    >{{ t('mcp.toolDestructive') }}</span>
                    <span
                      v-if="tool.annotations?.openWorld"
                      class="flex-none rounded-full border border-[color-mix(in_srgb,var(--tone,currentColor)_30%,transparent)] bg-[color-mix(in_srgb,var(--tone,currentColor)_13%,transparent)] px-1.5 text-10/4 d-tone-accent"
                    >{{ t('mcp.toolNetwork') }}</span>
                  </div>
                  <p
                    v-if="tool.unavailable"
                    data-testid="mcp-tool-unavailable-reason"
                    class="text-11 text-(--d-faint) text-pretty"
                  >
                    {{ unavailableReason(tool) }}
                  </p>
                  <div
                    v-else
                    class="flex flex-wrap items-center gap-1.5"
                  >
                    <SegmentedToggle
                      :model-value="tool.exposure ?? 'deferred'"
                      :options="exposureOptions"
                      :indicator-class="exposureIndicator(tool.exposure)"
                      :selected-class="(tool.exposure ?? 'deferred') === 'off' ? 'text-(--d-text)' : 'text-(--d-accent-text)'"
                      class="border border-(--d-border)"
                      :disabled="exposureLocked(server)"
                      data-testid="mcp-tool-exposure"
                      :aria-label="t('mcp.toolExposureLabel', { name: tool.name })"
                      :title="t('mcp.toolExposureTooltip')"
                      @update:model-value="(value: McpToolExposureSetting) => handleToolExposure(server, tool, value)"
                    />
                    <span
                      data-testid="mcp-tool-exposure-source"
                      class="rounded-full border border-(--d-border) bg-(--d-hover) px-1.75 text-10/4 text-(--d-faint-text)"
                      :title="t('mcp.toolExposureSourceTitle', { source: exposureSourceLabel(tool.exposureSource ?? 'config') })"
                    >{{ exposureSourceLabel(tool.exposureSource ?? 'config') }}</span>
                  </div>
                  <p
                    v-if="tool.description"
                    class="text-11 text-(--d-faint) text-pretty"
                  >
                    {{ tool.description }}
                  </p>
                </div>
              </div>
            </Transition>
          </template>
        </div>
      </div>
    </div>
    <!-- The form is its own stack overlay opened over this one; teleported so it is not clipped by this panel. -->
    <Teleport to="body">
      <Transition
        name="t-overlay"
        appear
      >
        <McpServerFormDialog
          v-if="formOpen"
          :editing-name="editingName"
          :editing-config="editingConfig"
          :servers="collisionServers"
          :submitting="mcpWriteInFlight"
          :write-error="mcpWriteError"
          :host="host?.name"
          @save="handleFormSave"
          @cancel="closeForm"
        />
      </Transition>
    </Teleport>
  </OverlayShell>
</template>
