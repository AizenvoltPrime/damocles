<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { FolderPlus, Plug } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { playAttention } from '@/composables/useAttention';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import type { AuthorityKind } from '@shared/project-location';
import type { DamoclesShellApi, ProjectConnection, ProjectsView, ShellHost, ShellPlatform, ShellProject, ShellProjectGroups, ShellRelocationNotice } from '../../preload/shell-channels';
import type { OverlayMenuItem, OverlayRect } from '../../preload/overlay-channels';
import { RAIL_GROUND, TOOLBAR_BUTTON } from './sidebar-section';
import RailAvatar from './RailAvatar.vue';
import RailCap from './RailCap.vue';
import ViewModeToggle from './ViewModeToggle.vue';
import { moveGroup, moveProject, moveProjectInGroup, stepGroup, stepProject, type OrderedProject, type ReorderResult } from './project-reorder';
import { distroHint, offersReopenInWsl, reopenFailureText, type WslReopens } from './wsl-reopen';
import { confirmStopMoving } from '../stop-moving';
import { folderAbsent } from '../folder-state';
import { usePointerReorder, type PointerDrag } from '../layout/usePointerReorder';
import { slideFrom } from '../layout/slide';
import type { RailNotices, RailRefusal } from './sidebar-notices';

const props = defineProps<{
  api: DamoclesShellApi;
  projects: readonly ShellProject[];
  selectedKey: string | undefined;
  // the saved SSH hosts, WSL distros and containers
  hosts: readonly ShellHost[];
  view: ProjectsView;
  groups: ShellProjectGroups;
  platform: ShellPlatform;
  // main's word on a Locate… or Retry of a project that is not selected
  relocationNotice?: ShellRelocationNotice | undefined;
  // shared with the WSL notice, so a project reopens once at a time
  wslReopens: WslReopens;
}>();
// notices: what the work column's notices card shows for the rail: its refusal, a reopen under way and what a look saved
const emit = defineEmits<{ notices: [notices: RailNotices] }>();
const { t } = useI18n();

const LOCAL_GROUP = 'local';
// the settle of an item the user moved, after the items around it slid with .t-row-move
const SETTLE = 'transition-transform duration-260 ease-(--ease-spring)';

const listId = useId();
const helpId = useId();
const listbox = ref<HTMLElement | null>(null);

interface GroupView {
  readonly key: string;
  readonly kind: AuthorityKind;
  readonly name: string;
  // the saved host behind a remote group
  readonly hostId?: string;
  // absent for this computer, which is always connected
  readonly connection?: ProjectConnection;
  readonly projects: readonly ShellProject[];
  readonly collapsed: boolean;
  readonly busy: { readonly absent: number; readonly waiting: number; readonly running: number };
}

type Row =
  | { readonly id: string; readonly domId: string; readonly kind: 'project'; readonly project: ShellProject }
  | { readonly id: string; readonly domId: string; readonly kind: 'header'; readonly group: GroupView };

const grouped = computed(() => props.view === 'grouped');
const ordered = computed<OrderedProject[]>(() => props.projects.map((project) => ({ key: project.key, group: project.authority.key })));

// Groups in main's group order, each with the projects it shows; a group with none (this computer, with only remote projects) is not drawn.
const hostOf = (authorityKey: string): ShellHost | undefined => props.hosts.find((host) => host.authorityKey === authorityKey);

const groupViews = computed<GroupView[]>(() => {
  const collapsed = new Set(props.groups.collapsed);
  return props.groups.order.flatMap((key): GroupView[] => {
    const members = props.projects.filter((project) => project.authority.key === key);
    const first = members[0];
    if (!first) return [];
    const remote = first.authority.kind !== 'local';
    return [{
      key,
      kind: first.authority.kind,
      name: remote ? first.authority.name : t('projects.group.local'),
      ...(first.authority.hostId === undefined ? {} : { hostId: first.authority.hostId }),
      ...(remote ? { connection: first.connection } : {}),
      projects: members,
      collapsed: collapsed.has(key),
      busy: {
        absent: members.filter(folderAbsent).length,
        waiting: members.reduce((sum, project) => sum + project.waiting, 0),
        running: members.reduce((sum, project) => sum + project.running, 0),
      },
    }];
  });
});
const shownGroupKeys = computed(() => groupViews.value.map((group) => group.key));

const projectRow = (project: ShellProject, index: number): Row => ({ id: `p:${project.key}`, domId: `${listId}-p${index}`, kind: 'project', project });
const groupRow = (group: GroupView, index: number): Row => ({ id: `g:${group.key}`, domId: `${listId}-g${index}`, kind: 'header', group });
const projectIndex = computed(() => new Map(props.projects.map((project, index) => [project.key, index])));
// The rows the arrow keys move through, in screen order.
const rows = computed<Row[]>(() => {
  if (!grouped.value) return props.projects.map(projectRow);
  return groupViews.value.flatMap((group, index) => [
    groupRow(group, index),
    ...(group.collapsed ? [] : group.projects.map((project) => projectRow(project, projectIndex.value.get(project.key)!))),
  ]);
});

// Keyboard position; the selection itself is main's (selectedKey).
const activeId = ref<string | undefined>();
const activeRow = computed(() => {
  const all = rows.value;
  const selected = props.projects.find((project) => project.key === props.selectedKey);
  return all.find((row) => row.id === activeId.value)
    ?? all.find((row) => row.id === `p:${props.selectedKey}`)
    ?? (selected ? all.find((row) => row.id === `g:${selected.authority.key}`) : undefined)
    ?? all[0];
});
// One tooltip at a time: the pointer's, else the keyboard position's once a key moved it, until the listbox loses focus or
// Escape closes it (WCAG 1.4.13).
const keyboardFocus = ref(false);
const hoveredId = ref<string>();
const tipId = computed(() => hoveredId.value ?? (keyboardFocus.value ? activeRow.value?.id : undefined));
function hover(id: string, hovered: boolean): void {
  if (hovered) hoveredId.value = id;
  else if (hoveredId.value === id) hoveredId.value = undefined;
}

// Only the latest refusal shows, and any later action on the rail clears it.
const refusal = shallowRef<RailRefusal | undefined>();
const announcement = ref('');

function select(project: ShellProject): void {
  refusal.value = undefined;
  activeId.value = `p:${project.key}`;
  void props.api.selectProject(project.key);
}

function trust(project: ShellProject): void {
  refusal.value = undefined;
  void props.api.grantTrust(project.key);
}

function setView(view: ProjectsView): void {
  refusal.value = undefined;
  void props.api.setProjectsView(view);
}

function toggleGroup(group: GroupView): void {
  refusal.value = undefined;
  activeId.value = `g:${group.key}`;
  void props.api.setProjectGroupCollapsed(group.key, !group.collapsed);
}

// The add button's menu: a local folder through the OS picker, or a remote one through the Connect dialog.
const addButton = ref<InstanceType<typeof Button> | null>(null);
const addMenuOpen = ref(false);
async function openAddMenu(): Promise<void> {
  refusal.value = undefined;
  if (addMenuOpen.value) return;
  addMenuOpen.value = true;
  try {
    const items: OverlayMenuItem[] = [
      { kind: 'item', id: 'local', label: t('remote.add.local'), icon: 'folder' },
      { kind: 'item', id: 'remote', label: t('remote.add.remote'), icon: 'cloud' },
      ...(props.hosts.length > 0 ? [{ kind: 'separator' } as const] : []),
      ...props.hosts.map((host): OverlayMenuItem => ({ kind: 'item', id: `host:${host.hostId}`, label: t('remote.add.onHost', { name: host.name }), icon: 'folder-open' })),
    ];
    const answer = await props.api.requestOverlay({ kind: 'menu', label: t('remote.add.menuLabel'), anchor: rectOf(addButton.value?.$el as HTMLElement | undefined), items });
    if (answer.kind !== 'menu') return;
    if (answer.itemId === 'local') await props.api.addProject();
    else if (answer.itemId === 'remote') await props.api.openConnect();
    else if (answer.itemId.startsWith('host:')) await props.api.openHostFolder(answer.itemId.slice('host:'.length));
  } finally {
    addMenuOpen.value = false;
  }
}

function openConnect(): void {
  refusal.value = undefined;
  void props.api.openConnect();
}

// main shows a refusal or the move in the selected project's folder card, and another project's as relocationNotice
async function locate(project: ShellProject): Promise<void> {
  refusal.value = undefined;
  await props.api.locateProject(project.key);
}

// Show project selects the project whose folder card says the rest; the selection never moves by itself (WCAG 3.2.5).
let relocationRefusal: RailRefusal | undefined;
watch(() => props.relocationNotice, (notice, before) => {
  if (notice?.id === before?.id) return;
  if (!notice) {
    if (refusal.value === relocationRefusal) refusal.value = undefined;
    return;
  }
  const { projectKey } = notice;
  relocationRefusal = {
    text: t(notice.state === 'paused' ? 'projects.locate.pausedNotice' : 'projects.locate.refusedNotice', { name: notice.name, reason: notice.reason.text }),
    code: notice.reason.code,
    action: { label: t('projects.locate.showProject'), run: () => props.api.selectProject(projectKey) },
  };
  refusal.value = relocationRefusal;
}, { immediate: true });

async function remove(project: ShellProject): Promise<void> {
  refusal.value = undefined;
  const result = await props.api.removeProject(project.key);
  if (!result.ok) refusal.value = { text: t('projects.removeRefused', { name: project.name, reason: result.reason }) };
}

// Project look…: the dialog opens in the overlay; what it saved stays said in the notices card until the next menu opens.
const lookSaved = ref('');
async function openLook(project: ShellProject): Promise<void> {
  refusal.value = undefined;
  const result = await props.api.projectLook(project.key);
  if (result.kind === 'failed') refusal.value = { text: t('projects.look.failed', { name: project.name, reason: result.reason }) };
  if (result.kind !== 'saved') return;
  const { name } = project;
  const shows = t('projects.look.shows', { name });
  if (result.look === 'none') lookSaved.value = t('projects.look.savedNone', { name });
  else if (result.look === 'touches') lookSaved.value = `${t('projects.look.saved.touches', { name })} ${shows}`;
  // a theme that is gone has no name, and one that cannot show is said to be missing
  else if (result.themeName === undefined) lookSaved.value = t('projects.look.saved.fullMissingUnknown', { name });
  else if (result.missingTheme) lookSaved.value = t('projects.look.saved.fullMissing', { name, theme: result.themeName });
  else lookSaved.value = `${t('projects.look.saved.full', { name, theme: result.themeName })} ${shows}`;
}

// A project or group moved by keyboard or menu: the item settles with a spring once the state shows it moved.
let settleId: string | undefined;

// Every reorder ends in main's write; the items move only when the next state shows the new order.
// false: main wrote nothing (the list changed under the move, or the write failed) and leaves saying so to the refusal.
async function commitProjects(order: readonly string[], id: string): Promise<boolean> {
  refusal.value = undefined;
  settleId = id;
  const saved = await props.api.reorderProjects(order);
  if (!saved) refusal.value = { text: t('projects.orderFailed') };
  return saved;
}

// Main's group order also holds groups with no project shown (this computer, empty); they keep their places.
async function commitGroups(shown: readonly string[], id: string): Promise<boolean> {
  refusal.value = undefined;
  settleId = id;
  const moved = new Set(shown);
  let next = 0;
  const saved = await props.api.reorderProjectGroups(props.groups.order.map((key) => (moved.has(key) ? shown[next++]! : key)));
  if (!saved) refusal.value = { text: t('projects.orderFailed') };
  return saved;
}

const projectStep = (project: ShellProject, delta: -1 | 1): ReorderResult => stepProject(ordered.value, project.key, delta, props.view);
const groupStep = (group: GroupView, delta: -1 | 1): ReorderResult => stepGroup(shownGroupKeys.value, group.key, delta);

async function stepRow(row: Row, delta: -1 | 1): Promise<void> {
  const name = row.kind === 'project' ? row.project.name : row.group.name;
  const result = row.kind === 'project' ? projectStep(row.project, delta) : groupStep(row.group, delta);
  if (!result.ok) return;
  const saved = row.kind === 'project' ? await commitProjects(result.order, row.id) : await commitGroups(result.order, row.id);
  if (saved) await announceMove(name, delta);
}

// delta: the places the item moved, negative for up
async function announceMove(name: string, delta: number): Promise<void> {
  // emptied first, so a second identical move is announced again
  announcement.value = '';
  await nextTick();
  announcement.value = t(delta < 0 ? 'projects.movedUp' : 'projects.movedDown', { name });
}

const moveItems = (up: ReorderResult, down: ReorderResult): OverlayMenuItem[] => [
  { kind: 'item', id: 'moveUp', label: t('projects.moveUp'), shortcut: props.platform === 'darwin' ? '⌥↑' : 'Alt+Up', disabled: !up.ok },
  { kind: 'item', id: 'moveDown', label: t('projects.moveDown'), shortcut: props.platform === 'darwin' ? '⌥↓' : 'Alt+Down', disabled: !down.ok },
];

// A WSL folder reopens in its own distro; a Windows folder in the distro the user picks, through /mnt, after saying what that costs.
const wslWrapped = (project: ShellProject): boolean => project.authority.kind === 'local' && project.wsl !== undefined;
// the newest reopen the menu started, which the notices card shows
const reopening = computed(() => [...props.wslReopens.reopening.values()].filter((reopen) => reopen.from === 'menu').at(-1));

watch([refusal, reopening, lookSaved], ([nextRefusal, nextReopening, nextLookSaved]) => {
  emit('notices', { refusal: nextRefusal, reopening: nextReopening && { name: nextReopening.name, distro: nextReopening.distro }, lookSaved: nextLookSaved });
}, { immediate: true });

async function reopenInWsl(project: ShellProject, distro: string, picked: boolean): Promise<void> {
  refusal.value = undefined;
  const result = await props.wslReopens.reopen(project, distro, { picked, from: 'menu' });
  if (result?.ok === false) refusal.value = { text: reopenFailureText(result, { name: project.name, distro }, t), code: result.code };
}

const DISTRO_ITEM = 'distro:';
async function reopenFolderInWsl(project: ShellProject, anchor: OverlayRect): Promise<void> {
  let distros: Awaited<ReturnType<DamoclesShellApi['listWslDistros']>>;
  try {
    distros = await props.api.listWslDistros();
  } catch {
    refusal.value = { text: t('projects.wsl.listFailed'), code: 'listFailed' };
    return;
  }
  if (distros.length === 0) {
    refusal.value = { text: t('projects.wsl.noDistros'), code: 'noDistros' };
    return;
  }
  const items = distros.map((distro): OverlayMenuItem => ({ kind: 'item', id: `${DISTRO_ITEM}${distro.distro}`, label: distro.distro, icon: 'square-terminal', hint: distroHint(distro, t) }));
  const picked = await props.api.requestOverlay({ kind: 'menu', label: t('projects.wsl.pickLabel', { name: project.name }), anchor, items });
  if (picked.kind !== 'menu' || !picked.itemId.startsWith(DISTRO_ITEM)) return;
  const distro = distros.find((candidate) => candidate.distro === picked.itemId.slice(DISTRO_ITEM.length));
  if (!distro) return;
  const confirmed = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('projects.wsl.confirmTitle', { name: project.name, distro: distro.distro }),
    message: t('projects.wsl.confirmMessage', { name: project.name, distro: distro.distro }),
    detail: { label: t('projects.wsl.folder'), text: project.fsPath },
    warning: { text: t('projects.wsl.confirmWarning', { distro: distro.distro }), running: false },
    confirmLabel: t('projects.wsl.confirm'),
    cancelLabel: t('projects.wsl.cancel'),
    danger: false,
  });
  if (confirmed.kind === 'confirm' && confirmed.confirmed) await reopenInWsl(project, distro.distro, true);
}

// A local or SSH folder with a devcontainer configuration offers Reopen in Container; main opens the Connect dialog on its attempt.
async function reopenInContainer(project: ShellProject): Promise<void> {
  refusal.value = undefined;
  try {
    const result = await props.api.reopenInContainer(project.key);
    // a failed or cancelled attempt is shown in the Connect dialog's timeline, which main opened
    if (!result.ok && (result.code === 'noDevcontainerConfig' || result.code === 'notLocalOrSsh')) refusal.value = { text: t(`projects.container.failure.${result.code}`, { name: project.name }), code: result.code };
  } catch (error) {
    console.error('[projects] reopening the folder in a container failed', error);
  }
}

// element: the avatar the menu was opened on, which Details hangs the host's card from
async function openProjectMenu(project: ShellProject, anchor: OverlayRect, element: HTMLElement | null): Promise<void> {
  activeId.value = `p:${project.key}`;
  lookSaved.value = '';
  const hostId = project.authority.hostId;
  // a folder that is not there offers Locate…, or Retry and Stop moving… while its move is paused, and no Trust or Reopen item
  const present = project.presence === undefined;
  const locatable = !present && !project.locateUnsupported && project.relocation?.state !== 'running' && project.relocation?.state !== 'paused' && project.relocation?.state !== 'notLocatable';
  const paused = project.relocation?.state === 'paused';
  const abandonable = project.relocation?.state === 'paused' && project.relocation.abandonable === true;
  const wslDistro = present && wslWrapped(project) ? project.wsl?.distro : undefined;
  const devcontainerConfig = !present || wslWrapped(project) ? undefined : project.devcontainerConfig;
  const rebuildable = project.authority.kind === 'container' && hostOf(project.authority.key)?.container?.origin === 'devcontainer';
  const items: OverlayMenuItem[] = [
    ...(locatable ? [{ kind: 'item', id: 'locate', label: t('projects.locate.action'), icon: 'folder-search' } as const, { kind: 'separator' } as const] : []),
    ...(paused ? [
      { kind: 'item', id: 'retry', label: t('projects.locate.retry'), icon: 'rotate-cw' } as const,
      ...(abandonable ? [{ kind: 'item', id: 'abandon', label: t('projects.locate.abandon'), icon: 'circle-x', danger: true } as const] : []),
      { kind: 'separator' } as const,
    ] : []),
    ...(project.trusted || !present ? [] : [{ kind: 'item', id: 'trust', label: t('projects.trust'), icon: 'shield-check' } as const, { kind: 'separator' } as const]),
    ...(wslDistro === undefined ? [] : [{ kind: 'item', id: 'reopenInWslDistro', label: t('wsl.notice.reopen'), icon: 'square-terminal', hint: wslDistro } as const, { kind: 'separator' } as const]),
    ...(present && offersReopenInWsl(project, props.platform) ? [{ kind: 'item', id: 'reopenInWsl', label: t('projects.reopenInWsl'), icon: 'square-terminal' } as const, { kind: 'separator' } as const] : []),
    ...(devcontainerConfig === undefined ? [] : [{ kind: 'item', id: 'reopenInContainer', label: t('projects.container.reopen'), icon: 'box', hint: devcontainerConfig } as const, { kind: 'separator' } as const]),
    ...(rebuildable ? [{ kind: 'item', id: 'rebuildContainer', label: t('projects.container.rebuild'), icon: 'rotate-cw' } as const, { kind: 'separator' } as const] : []),
    ...(hostId === undefined ? [] : [
      { kind: 'item', id: 'hostDetails', label: t('remote.connect.details', { name: project.authority.name }), icon: 'server' } as const,
      { kind: 'item', id: 'openFolder', label: t('projects.openAnotherFolder', { name: project.authority.name }), icon: 'folder-plus' } as const,
      { kind: 'item', id: 'rename', label: t('projects.renameHost', { name: project.authority.name }), icon: 'pencil' } as const,
      { kind: 'separator' } as const,
    ]),
    ...moveItems(projectStep(project, -1), projectStep(project, 1)),
    { kind: 'separator' },
    { kind: 'item', id: 'look', label: t('projects.look.action'), icon: 'palette' },
    { kind: 'separator' },
    { kind: 'item', id: 'remove', label: t('projects.remove'), icon: 'folder-minus', danger: true },
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('projects.menuLabel', { name: project.name }), anchor, items });
  if (answer.kind !== 'menu') return;
  const row = rows.value.find((candidate) => candidate.id === `p:${project.key}`);
  if (answer.itemId === 'trust') trust(project);
  else if (answer.itemId === 'locate') await locate(project);
  else if (answer.itemId === 'retry') await props.api.retryRelocation(project.key);
  else if (answer.itemId === 'abandon') await confirmStopMoving(props.api, project, t);
  else if (answer.itemId === 'reopenInWsl') await reopenFolderInWsl(project, anchor);
  else if (answer.itemId === 'reopenInWslDistro' && wslDistro !== undefined) await reopenInWsl(project, wslDistro, false);
  else if (answer.itemId === 'reopenInContainer') await reopenInContainer(project);
  else if (answer.itemId === 'rebuildContainer') await props.api.rebuildContainer(project.key);
  else if (answer.itemId === 'remove') await remove(project);
  else if (answer.itemId === 'look') await openLook(project);
  else if (answer.itemId === 'moveUp' && row) await stepRow(row, -1);
  else if (answer.itemId === 'moveDown' && row) await stepRow(row, 1);
  else if (answer.itemId === 'hostDetails') await openHostDetails(hostId, element);
  else if (answer.itemId === 'openFolder' && hostId !== undefined) await props.api.openHostFolder(hostId);
  // renames on the host's card, which opens with its name field
  else if (answer.itemId === 'rename' && hostId !== undefined) await props.api.renameHostOnCard(hostId);
}

async function openGroupMenu(group: GroupView, anchor: OverlayRect, element: HTMLElement | null): Promise<void> {
  activeId.value = `g:${group.key}`;
  const hostId = group.hostId;
  const items: OverlayMenuItem[] = [
    ...(hostId === undefined ? [] : [
      { kind: 'item', id: 'hostDetails', label: t('remote.connect.details', { name: group.name }), icon: 'server' } as const,
      { kind: 'item', id: 'openFolder', label: t('projects.group.openFolder', { name: group.name }), icon: 'folder-plus' } as const,
      { kind: 'item', id: 'rename', label: t('projects.group.rename'), icon: 'pencil' } as const,
      { kind: 'separator' } as const,
    ]),
    ...moveItems(groupStep(group, -1), groupStep(group, 1)),
  ];
  const answer = await props.api.requestOverlay({ kind: 'menu', label: t('projects.menuLabel', { name: group.name }), anchor, items });
  if (answer.kind !== 'menu') return;
  const row = rows.value.find((candidate) => candidate.id === `g:${group.key}`);
  if (answer.itemId === 'moveUp' && row) await stepRow(row, -1);
  else if (answer.itemId === 'moveDown' && row) await stepRow(row, 1);
  else if (answer.itemId === 'hostDetails') await openHostDetails(hostId, element);
  else if (answer.itemId === 'openFolder' && hostId !== undefined) await props.api.openHostFolder(hostId);
  else if (answer.itemId === 'rename' && hostId !== undefined) await props.api.renameHostOnCard(hostId);
}

function openRowMenu(row: Row, anchor: OverlayRect): void {
  refusal.value = undefined;
  const element = document.getElementById(row.domId);
  if (row.kind === 'project') void openProjectMenu(row.project, anchor, element);
  else void openGroupMenu(row.group, anchor, element);
}

function onContextMenu(row: Row, event: MouseEvent): void {
  event.preventDefault();
  openRowMenu(row, { x: event.clientX, y: event.clientY, width: 0, height: 0 });
}

// Main reads the ssh config before the overlay covers the window, so a second click meanwhile would open a second card.
let hostDetailsOpen = false;
async function openHostDetails(hostId: string | undefined, element: Element | null | undefined): Promise<void> {
  if (hostId === undefined || hostDetailsOpen) return;
  hostDetailsOpen = true;
  try {
    await props.api.showHostCard(hostId, rectOf(element));
  } catch (error) {
    // main shows a failure to open the card itself; a rejection is a refused request
    console.error('[projects] opening the host card failed', error);
  } finally {
    hostDetailsOpen = false;
  }
}

function rectOf(element: Element | null | undefined): OverlayRect {
  const rect = element?.getBoundingClientRect();
  return rect ? { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height } : { x: 0, y: 0, width: 0, height: 0 };
}

function reveal(row: Row | undefined): void {
  if (row) void nextTick(() => document.getElementById(row.domId)?.scrollIntoView({ block: 'nearest' }));
}

function moveActive(index: number): void {
  const row = rows.value[Math.min(Math.max(index, 0), rows.value.length - 1)];
  if (!row) return;
  activeId.value = row.id;
  reveal(row);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    if (tipId.value === undefined) return;
    keyboardFocus.value = false;
    hoveredId.value = undefined;
    event.preventDefault();
    return;
  }
  const row = activeRow.value;
  if (!row) return;
  const index = rows.value.indexOf(row);
  const header = row.kind === 'header' ? row.group : undefined;
  if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    activeId.value = row.id;
    void stepRow(row, event.key === 'ArrowUp' ? -1 : 1);
  } else if (event.key === 'ArrowDown') moveActive(index + 1);
  else if (event.key === 'ArrowUp') moveActive(index - 1);
  else if (event.key === 'Home') moveActive(0);
  else if (event.key === 'End') moveActive(rows.value.length - 1);
  else if (event.key === 'Enter' || event.key === ' ') {
    if (header) toggleGroup(header);
    else if (row.kind === 'project') select(row.project);
  } else if (header && ((event.key === 'ArrowRight' && header.collapsed) || (event.key === 'ArrowLeft' && !header.collapsed))) toggleGroup(header);
  else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) openRowMenu(row, rectOf(document.getElementById(row.domId)));
  else return;
  keyboardFocus.value = true;
  event.preventDefault();
}

// A project selected from elsewhere (a notification, the palette) scrolls into view, or its folded group's cap does.
watch(() => props.selectedKey, (key) => {
  const project = props.projects.find((candidate) => candidate.key === key);
  if (!project) return;
  reveal(rows.value.find((row) => row.id === `p:${project.key}`) ?? rows.value.find((row) => row.id === `g:${project.authority.key}`));
}, { flush: 'post' });

const dragIdOf = (element: Element | null): string | undefined => element?.closest<HTMLElement>('[data-drag-id]')?.dataset.dragId;

function refuseDrop(project: ShellProject, target: GroupView): void {
  const own = project.authority.key;
  const host = project.authority.name;
  const text = own === LOCAL_GROUP
    ? t('projects.otherGroupFromLocal', { project: project.name, target: target.name })
    : target.key === LOCAL_GROUP
      ? t('projects.otherGroupToLocal', { project: project.name, host })
      : t('projects.otherGroup', { project: project.name, host, target: target.name });
  const hostId = target.hostId;
  const action = target.key === LOCAL_GROUP
    ? { label: t('projects.openLocalFolder'), run: () => props.api.addProject() }
    : hostId !== undefined ? { label: t('projects.group.openFolder', { name: target.name }), run: () => props.api.openHostFolder(hostId) } : undefined;
  refusal.value = action ? { text, action } : { text };
}

// A project let go over another host's group is refused there; false slides the avatar back.
async function dropRow(current: PointerDrag): Promise<boolean> {
  refusal.value = undefined;
  const key = current.id.slice(current.id.indexOf(':') + 1);
  const project = props.projects.find((candidate) => candidate.key === key && current.id.startsWith('p:'));
  const foreign = groupViews.value.find((group) => group.key === current.foreign);
  if (foreign && project) {
    refuseDrop(project, foreign);
    return false;
  }
  const result = !project
    ? moveGroup(shownGroupKeys.value, key, current.target)
    : current.zone === undefined
      ? moveProject(ordered.value, key, current.target)
      : moveProjectInGroup(ordered.value, key, current.zone, current.target);
  if (!result.ok) return false;
  const saved = project ? await commitProjects(result.order, current.id) : await commitGroups(result.order, `g:${key}`);
  const name = project?.name ?? groupViews.value.find((group) => group.key === key)?.name;
  if (saved && name !== undefined) void announceMove(name, current.target - current.index);
  return saved;
}

// In the grouped view a project stays in its host's group; one line marks where the dragged item lands.
const { drag, line, onPointerDown, onClickCapture, onTransitionEnd: onDragEnd, itemAttrs, clear: clearDrag } = usePointerReorder({
  container: listbox,
  axis: 'y',
  slot: { kind: 'line' },
  pressed: (target) => {
    const cap = target.closest('[data-testid="project-group-header"]');
    const id = dragIdOf(cap ? cap.closest('[data-testid="project-group"]') : target);
    if (id === undefined) return undefined;
    const project = id.startsWith('p:') ? props.projects.find((candidate) => `p:${candidate.key}` === id) : undefined;
    return grouped.value && project ? { id, zone: project.authority.key } : { id };
  },
  zones: () => [...(listbox.value?.querySelectorAll<HTMLElement>('[data-testid="project-group"]') ?? [])].map((element) => ({ key: element.dataset.group!, element })),
  drop: dropRow,
  published: () => [props.projects, props.groups],
  settleClass: SETTLE,
});
// a drop over another host's group is refused, so no slot there
const dropLine = computed(() => (drag.value?.foreign === undefined ? line.value : null));
// A dragged item stacks above the caps' marks, so theme CSS stops at it while it does (data-theme-stop:z-5).
function dragAttrs(id: string): Record<string, unknown> {
  const attrs = itemAttrs(id);
  return attrs['data-dragging'] === undefined ? attrs : { ...attrs, 'data-theme-stop': '' };
}

const layoutSignature = computed(() => `${props.view}\n${rows.value.map((row) => row.id).join('\n')}`);

function flipRects(): Map<string, DOMRect> {
  return new Map([...(listbox.value?.querySelectorAll<HTMLElement>('[data-flip]') ?? [])].map((element) => [element.dataset.flip!, element.getBoundingClientRect()]));
}

function glide(before: Map<string, DOMRect>, settle: string | undefined): void {
  slideFrom([...listbox.value?.querySelectorAll<HTMLElement>('[data-flip]') ?? []].flatMap((element) => {
    const from = before.get(element.dataset.flip!);
    return from ? [{ element, from, classes: element.dataset.flip === settle ? SETTLE.split(' ') : ['t-row-move'] }] : [];
  }));
}

// Measured before the DOM changes (pre flush), with any drag still drawn, so a dropped item settles from where it was let go.
watch(layoutSignature, () => {
  const settle = settleId;
  settleId = undefined;
  const before = prefersReducedMotion() ? undefined : flipRects();
  clearDrag();
  if (before) void nextTick(() => glide(before, settle));
}, { flush: 'pre' });

// A group that unfolds reveals its avatars one after another; one that folds keeps them, hidden from assistive technology, until
// they tucked away. The classes sit on the avatars, whose root is a fragment no Transition can animate.
const revealing = ref(new Set<string>());
const folding = ref(new Set<string>());
watch(() => props.groups.collapsed, (now, before) => {
  const unfolded = before.filter((key) => !now.includes(key));
  const folded = now.filter((key) => !before.includes(key));
  folding.value = new Set([...folding.value].filter((key) => now.includes(key)));
  if (prefersReducedMotion()) return;
  const keysIn = (groups: readonly string[]): string[] => props.projects.filter((project) => groups.includes(project.authority.key)).map((project) => project.key);
  revealing.value = new Set([...[...revealing.value].filter((key) => !keysIn(folded).includes(key)), ...keysIn(unfolded)]);
  folding.value = new Set([...folding.value, ...folded]);
}, { flush: 'pre' });
const shownIn = (group: GroupView): readonly ShellProject[] => (group.collapsed && !folding.value.has(group.key) ? [] : group.projects);
function motionClass(project: ShellProject): string | undefined {
  if (folding.value.has(project.authority.key)) return 't-tuck-leave-active';
  if (fresh.value.has(project.key)) return 'd-row-drop';
  return revealing.value.has(project.key) ? 'd-row-reveal' : undefined;
}

// A project that joins the rail after it mounted drops into place, then draws the eye once.
const fresh = ref(new Set<string>());
watch(() => props.projects.map((project) => project.key), (now, before) => {
  const added = now.filter((key) => !before.includes(key));
  if (added.length === 0) return;
  fresh.value = new Set([...fresh.value, ...added]);
  for (const key of added) {
    const group = groupViews.value.find((candidate) => candidate.projects.some((project) => project.key === key));
    if (grouped.value && group?.collapsed) void props.api.setProjectGroupCollapsed(group.key, false);
  }
  reveal(rows.value.find((candidate) => candidate.id === `p:${added[0]}`));
});

// animationcancel too, so a theme that stops the animation never leaves a folded group's avatars drawn
function onAvatarAnimationEnd(project: ShellProject, event: AnimationEvent): void {
  if (event.target !== event.currentTarget) return;
  const { key } = project;
  if (event.animationName === 'd-tuck-out') {
    folding.value = new Set([...folding.value].filter((group) => group !== project.authority.key));
    return;
  }
  if (event.animationName !== 'd-tuck-in') return;
  if (revealing.value.has(key)) revealing.value = new Set([...revealing.value].filter((candidate) => candidate !== key));
  if (!fresh.value.has(key)) return;
  const avatar = event.currentTarget as HTMLElement;
  fresh.value = new Set([...fresh.value].filter((candidate) => candidate !== key));
  // after the render that drops d-row-drop, which rewrites the avatar's class list
  void nextTick(() => playAttention(avatar));
}

defineExpose({
  // with no project to focus, Add project takes it, so focus never falls to the page
  focus: (): boolean => {
    if (!listbox.value) {
      const add = addButton.value?.$el as HTMLElement | undefined;
      add?.focus();
      return add !== undefined;
    }
    activeId.value = undefined;
    listbox.value.focus();
    return true;
  },
});
</script>

<template>
  <!-- Logical properties throughout, so the rail mirrors in a right-to-left page. -->
  <div
    data-testid="sidebar-projects"
    class="flex w-12 shrink-0 flex-col items-center border-e border-(--d-border) pt-1.5 pb-2"
    :class="RAIL_GROUND"
  >
    <!-- Paint only: the caps' host marks sit in the rail's fixed width, where a themed size would push them out of its clip. -->
    <div
      data-theme-scope="sidebar"
      data-theme-scope-paint
      class="flex min-h-0 w-full flex-1 flex-col"
    >
      <!-- A listbox with aria-activedescendant, which no shadcn part provides outside a popup; caps and avatars are its own
           options, so the arrow keys move through both views alike. -->
      <div
        v-if="projects.length > 0"
        :id="listId"
        ref="listbox"
        role="listbox"
        tabindex="0"
        data-testid="projects-list"
        :aria-label="t('projects.listLabel')"
        :aria-describedby="helpId"
        :aria-activedescendant="activeRow?.domId"
        class="group/list relative flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-x-hidden overflow-y-auto focus-visible:outline-hidden"
        @keydown="onKeydown"
        @blur="keyboardFocus = false"
        @pointerdown="onPointerDown"
        @click.capture="onClickCapture"
        @transitionend="onDragEnd"
      >
        <template v-if="!grouped">
          <RailAvatar
            v-for="(project, index) in projects"
            :id="`${listId}-p${index}`"
            :key="project.key"
            v-bind="dragAttrs(`p:${project.key}`)"
            :project="project"
            :selected="project.key === selectedKey"
            :active="activeRow?.id === `p:${project.key}`"
            :open="tipId === `p:${project.key}`"
            :grouped="false"
            :host="hostOf(project.authority.key)"
            :class="{ 'd-row-drop': fresh.has(project.key) }"
            @hover="hover(`p:${project.key}`, $event)"
            @click="select(project)"
            @contextmenu="onContextMenu(projectRow(project, index), $event)"
            @animationend="onAvatarAnimationEnd(project, $event)"
          />
        </template>
        <template v-else>
          <RailCap
            v-for="(group, index) in groupViews"
            :key="group.key"
            v-bind="dragAttrs(`group:${group.key}`)"
            :data-refuse="drag?.foreign === group.key || undefined"
            :group-key="group.key"
            :kind="group.kind"
            :name="group.name"
            :connection="group.connection"
            :host="hostOf(group.key)"
            :collapsed="group.collapsed"
            :cap-id="`${listId}-g${index}`"
            :active="activeRow?.id === `g:${group.key}`"
            :open="tipId === `g:${group.key}`"
            :count="group.projects.length"
            :busy="group.busy"
            :class="index > 0 ? 'border-t border-(--d-border) pt-1.5' : ''"
            @hover="hover(`g:${group.key}`, $event)"
            @toggle="toggleGroup(group)"
            @host-details="openHostDetails(group.hostId, $event)"
            @contextmenu="onContextMenu(groupRow(group, index), $event)"
          >
            <RailAvatar
              v-for="(project, at) in shownIn(group)"
              :id="`${listId}-p${projectIndex.get(project.key)}`"
              :key="project.key"
              v-bind="dragAttrs(`p:${project.key}`)"
              :project="project"
              :selected="project.key === selectedKey"
              :active="activeRow?.id === `p:${project.key}`"
              :open="tipId === `p:${project.key}`"
              :grouped="true"
              :host="hostOf(project.authority.key)"
              :class="motionClass(project)"
              :style="{ '--reveal-index': at }"
              :aria-hidden="group.collapsed || undefined"
              @hover="hover(`p:${project.key}`, $event)"
              @click="select(project)"
              @contextmenu.stop="onContextMenu(projectRow(project, projectIndex.get(project.key)!), $event)"
              @animationend="onAvatarAnimationEnd(project, $event)"
              @animationcancel="onAvatarAnimationEnd(project, $event)"
            />
          </RailCap>
        </template>
        <div
          v-if="dropLine !== null"
          aria-hidden="true"
          data-testid="projects-drop-line"
          data-theme-stop
          class="pointer-events-none absolute inset-x-1.5 z-6 h-0.5 -translate-y-1/2 rounded-full bg-(--d-accent-fill)"
          :style="{ insetBlockStart: `${dropLine}px` }"
        />
      </div>
      <div
        v-else
        class="flex-1"
      />
    </div>
    <p
      :id="helpId"
      class="sr-only"
    >
      {{ t('projects.keyboardHelp') }}
    </p>
    <div class="flex w-full shrink-0 flex-col items-center gap-1 border-t border-(--d-border) pt-1.5">
      <Button
        ref="addButton"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="add-project"
        :class="[TOOLBAR_BUTTON, 'size-7']"
        aria-haspopup="menu"
        :aria-expanded="addMenuOpen"
        :aria-label="t('projects.add')"
        :title="t('projects.add')"
        @click="openAddMenu"
      >
        <FolderPlus aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="connect-host"
        :class="[TOOLBAR_BUTTON, 'size-7']"
        :aria-label="t('projects.connect')"
        :title="t('projects.connect')"
        @click="openConnect"
      >
        <Plug aria-hidden="true" />
      </Button>
      <ViewModeToggle
        v-if="projects.length > 0"
        data-testid="projects-view"
        :data-view="view"
        :target="grouped ? 'list' : 'tree'"
        :label="grouped ? t('projects.viewAsList') : t('projects.viewByHost')"
        class="size-7"
        @click="setView(grouped ? 'flat' : 'grouped')"
      />
    </div>
    <!-- The notices card shows the reopen and the look saved; these regions, mounted empty, speak them once. -->
    <p
      role="status"
      data-testid="projects-reopening-status"
      class="sr-only"
    >
      {{ reopening ? t('projects.wsl.reopening', { name: reopening.name, distro: reopening.distro }) : '' }}
    </p>
    <p
      data-testid="projects-announcement"
      class="sr-only"
      aria-live="polite"
    >
      {{ announcement }}
    </p>
    <p
      role="status"
      data-testid="projects-look-saved"
      class="sr-only"
    >
      {{ lookSaved }}
    </p>
  </div>
</template>
