<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, triggerRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useVirtualList } from '@vueuse/core';
import { Ban, ChevronRight, Copy, CopyMinus, FilePlus, FolderInput, FolderPlus } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { remPx } from '@/composables/useRemPx';
import { useDragAutoScroll } from '@/composables/useDragAutoScroll';
import { FILE_DRAG_MIME, FILES_ROW_DRAG_MIME, MAX_FILE_DRAG_PATHS, parseFileDragPayload, serializeFileDragPayload, type FileDragPayload } from '@shared/file-drag';
import { visibleText } from '@shared/visible-text';
import { distinctParents, isRelativeFilePath } from '@shared/relative-path';
import { MAX_FILE_NAME_LENGTH, type DamoclesShellApi, type FileEntry, type FileRef, type FileRefs, type FilesPasteResult, type FilesTransferStartResult, type FilesViewState, type ShellEditorTab, type ShellPlatform, type ShellViewState, type ShownFolder } from '../../preload/shell-channels';
import type { OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';
import type { ScmDecoration, ScmLetter, ScmResource, ScmTone } from '../../preload/scm-channels';
import { parseRootKey } from '../../preload/folder-root';
import { fileNameProblem } from '../../preload/file-names';
import { isServablePreviewPath } from '../../../core/served-pages/serve-policy';
import { ancestorsOf, autoRevealExcluded, childPath, flattenTree, nameOf, parentOf, type Listing, type TreeEdit, type TreeRow } from '../files-tree';
import { isLetterKey } from '../letter-key';
import { actionTargets, NO_SELECTION, pruneSelection, selectAll, selectOnly, selectRange, toggleSelected, withAnchor, type FilesSelection } from '../files-selection';
import FileIcon from './FileIcon.vue';
import { tidyMenu } from '../../preload/overlay-channels';
import { EDITOR_STORE } from '../editor/editor-store';
import { SCM_STORE } from '../scm/scm-store';
import { TONE_TEXT } from '../scm/scm-list';
import StatusLetter from '../scm/StatusLetter.vue';
import ToolPane from './ToolPane.vue';
import { TOOLBAR_BUTTON } from './sidebar-section';
import FilesBranchChip from './FilesBranchChip.vue';
import FilesTransferRow from './FilesTransferRow.vue';

const props = defineProps<{
  api: DamoclesShellApi;
  // the root key of the shown folder (D31): the project's, or its selected chat's worktree's
  projectKey: string | undefined;
  // the selected project's shown folder, for the branch chip
  shown?: ShownFolder | undefined;
  // the New Chat in This Worktree shortcut the branch chip's menu shows
  newChatInWorktreeShortcut?: string | undefined;
  projectName: string;
  // this computer's OS, for shortcut labels
  platform: ShellPlatform;
  // the OS the project's files are on, whose file name rules a typed name follows
  projectPlatform: ShellPlatform;
  // false: the project's host has no trash, so a delete is permanent
  trash: boolean;
  collapsed: boolean;
  // the project's host is away: the tree stays readable, dimmed
  away?: boolean | undefined;
  // a project on another computer, whose menu offers Download...
  remote?: boolean | undefined;
  // the remote project's host is not connected: Download... is disabled
  offline?: boolean | undefined;
  // the host's name while its Damocles server cannot copy files: drops, Paste, Copy files here... and Download... are off
  transfersUnsupportedOn?: string | undefined;
  // the shown folder is the project's own and is not there (ShellProject.presence): nothing lists until it is back
  presence?: 'missing' | 'unavailable' | undefined;
  // ShellViewState.files: the place the shown root was left in, restored when the tree shows it
  saved?: ShellViewState['files'] | undefined;
}>();
const emit = defineEmits<{ expand: [] }>();
const { t, locale } = useI18n();
const editor = inject(EDITOR_STORE)!;
const scm = inject(SCM_STORE)!;

// rem of a tree row (the reference's 24px) and of each level's indent (14px), from its 8px start.
const ROW_REM = 1.5;
const INDENT_REM = 0.875;
const INDENT_START_REM = 0.5;

const listings = shallowRef(new Map<string, Listing>());
const expanded = shallowRef(new Set<string>());
const edit = ref<TreeEdit | null>(null);
const editName = ref('');
const editTouched = ref(false);
// The tree's one current row, which its ring, keys and clipboard events act on, by path so it survives refreshes: '' is the
// project folder, which has no row, and null none chosen yet.
const focusedPath = ref<string | null>(null);
const treeId = useId();
const helpId = useId();
const unsupportedId = useId();
// Cmd+Space opens Spotlight and Ctrl+Space often switches input sources on macOS, so its help names Cmd+Shift+Enter.
const keyboardHelp = computed(() => (props.platform === 'darwin'
  ? t('files.keyboardHelp', { mod: 'Cmd', toggle: 'Cmd+Shift+Enter', delete: 'Cmd+Backspace' })
  : t('files.keyboardHelp', { mod: 'Ctrl', toggle: 'Ctrl+Space', delete: 'Delete' })));
const unsupportedText = computed(() => (props.transfersUnsupportedOn === undefined ? '' : t('files.transfersUnsupported', { host: visibleText(props.transfersUnsupportedOn) })));

const rows = computed(() => flattenTree(listings.value, expanded.value, edit.value));
const rowKey = (row: TreeRow): string => (row.kind === 'entry' ? `entry:${row.path}` : `input:${row.edit.mode}`);
// The name being typed placed in its folder, so parent-qualified icons match; a folder being renamed stays open while expanded.
const inputIcon = (row: Extract<TreeRow, { kind: 'input' }>): { path: string; open: boolean } => {
  const name = editName.value || row.name;
  return row.edit.mode === 'rename'
    ? { path: childPath(parentOf(row.edit.path), name), open: expanded.value.has(row.edit.path) }
    : { path: childPath(row.edit.parentDir, name), open: false };
};
const { list: visibleRows, containerProps, wrapperProps, scrollTo } = useVirtualList(rows, { itemHeight: () => remPx(ROW_REM), overscan: 10 });

const rowId = (index: number): string => `${treeId}-${index}`;
const entryPath = (row: TreeRow): string | undefined => (row.kind === 'entry' ? row.path : undefined);
// The entry in the row's place, which the box of its rename takes.
const placedPath = (row: TreeRow): string | undefined => (row.kind === 'input' && row.edit.mode === 'rename' ? row.edit.path : entryPath(row));
const indexOf = (path: string): number => rows.value.findIndex((row) => entryPath(row) === path);
// The index of the path that stands for `path`: its own, else the nearest folder above it, which hides it while collapsed.
function standInIndex(among: ReadonlyArray<string | undefined>, path: string): number {
  for (const shown of [path, ...ancestorsOf(path).reverse()]) {
    const index = among.indexOf(shown);
    if (index >= 0) return index;
  }
  return -1;
}
// None chosen yet leaves the first row.
const focusedIndex = computed(() => {
  const path = focusedPath.value;
  if (path === '') return -1;
  const index = path === null ? -1 : standInIndex(rows.value.map(entryPath), path);
  return index >= 0 ? index : rows.value.findIndex((row) => row.kind === 'entry');
});
// Undefined while the list scrolled the current row away: an id of no element is no active descendant.
const activeDescendant = computed(() => (visibleRows.value.some(({ index }) => index === focusedIndex.value) ? rowId(focusedIndex.value) : undefined));
// The ring is the current row's; with the project folder current, which has no row, it is the tree's.
const TREE_RING = 'focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-(--d-accent-fill)';
const treeRing = computed(() => (focusedIndex.value < 0 ? TREE_RING : 'focus-visible:outline-hidden'));
// Forced colors outline every selected row in CanvasText, so the current row's ring is told apart by the system's focus color.
const ROW_RING = [
  'group-focus-visible/tree:outline group-focus-visible/tree:-outline-offset-1 group-focus-visible/tree:outline-(--d-accent-fill)',
  'forced-colors:group-focus-visible/tree:outline-2 forced-colors:group-focus-visible/tree:-outline-offset-2 forced-colors:group-focus-visible/tree:outline-[Highlight]',
];
// The shown rows in display order, a row being renamed included.
const shownPaths = computed(() => rows.value.flatMap((row) => placedPath(row) ?? []));
const selection = shallowRef<FilesSelection>(NO_SELECTION);
watch(shownPaths, (shown) => {
  selection.value = pruneSelection(selection.value, new Set(shown));
});
const isSelected = (path: string): boolean => selection.value.paths.has(path);
const announcement = ref('');
// A live region set to the text it holds says nothing, so it is emptied first.
function announce(text: string): void {
  countSaid = undefined;
  announcement.value = '';
  void nextTick(() => {
    announcement.value = text;
  });
}
const countText = computed(() => {
  const count = selection.value.paths.size;
  return count === 0 ? t('files.selection.cleared') : t('files.selection.count', count, { named: { count } });
});
// The count the region holds, which follows the selection until that is cleared or something else is said.
let countSaid: string | undefined;
function announceCount(): void {
  announce(countText.value);
  if (selection.value.paths.size > 0) countSaid = countText.value;
}
watch(countText, (text) => {
  if (countSaid !== undefined && countSaid !== text) announceCount();
});
// The rows an action on `path`, '' for no row, acts on, without those inside another of them.
const targetsOf = (path: string): string[] => distinctParents(actionTargets(selection.value, shownPaths.value, path));
// What a mention of `path` takes: every file the action acts on, one inside a selected folder too, never the folders.
function filesOf(path: string): string[] {
  const folders = new Set(rows.value.flatMap((row) => (row.directory ? placedPath(row) ?? [] : [])));
  return actionTargets(selection.value, shownPaths.value, path).filter((each) => !folders.has(each));
}
const rootListing = computed(() => listings.value.get(''));

type RowDecoration = { readonly own: ScmDecoration | undefined; readonly ignored: boolean; readonly letter: ScmLetter | undefined; readonly dot: ScmTone | undefined; readonly title: string | undefined };
// B3: source control's decoration of a row: a file's (or a submodule folder's) letter, a folder's dot for its changed descendants,
// and ignored entries faded. Main computes the files; the folder dots come from them here.
function decorationOf(row: Extract<TreeRow, { kind: 'entry' }>): RowDecoration {
  const own = scm.decorationOf(props.projectKey, row.path);
  const ignored = row.ignored || own?.tone === 'ignored';
  const letter = own?.letter;
  const dot = row.directory && letter === undefined && !ignored ? scm.folderToneOf(props.projectKey, row.path) : undefined;
  return { own, ignored, letter, dot, title: own?.status ? t(`scm.status.${own.status}`) : own?.submodule ? t('files.decoration.submodule') : undefined };
}
const linkText = (link: NonNullable<FileEntry['link']>): string => t(link.broken ? 'files.link.broken' : 'files.link.to', { target: visibleText(link.target) });
const rowTitle = (row: Extract<TreeRow, { kind: 'entry' }>): string => (row.link ? `${visibleText(row.path)}\n${linkText(row.link)}` : visibleText(row.path));
// The rendered rows' decorations, worked out once per render.
const decorations = computed(() => new Map(visibleRows.value.flatMap(({ data }) => (data.kind === 'entry' ? [[data.path, decorationOf(data)] as const] : []))));
const decoration = (row: Extract<TreeRow, { kind: 'entry' }>): RowDecoration => decorations.value.get(row.path) ?? decorationOf(row);

function setListing(dir: string, listing: Listing): void {
  listings.value.set(dir, listing);
  triggerRef(listings);
}

// The listing request in flight per directory, so a reveal waits for the folder it walks through.
let pending = new Map<string, Promise<void>>();

// report: a user action waits on the listing, so main reports a failure in the Files toast.
function load(dir: string, report = false): Promise<void> {
  const key = props.projectKey;
  if (key === undefined || props.presence !== undefined) return Promise.resolve();
  if (!listings.value.has(dir)) setListing(dir, { state: 'loading' });
  const requests = pending;
  const request: Promise<void> = props.api.listFiles({ projectKey: key, relativeDir: dir, ...(report ? { report } : {}) }).then((result): Promise<void> | undefined => {
    // Answers may arrive out of order: only the newest request's is shown, and an older request settles with it.
    const newest = requests.get(dir);
    if (newest !== request) return newest;
    // The project changed while the listing was on its way.
    if (key !== props.projectKey) return undefined;
    const before = listings.value.get(dir);
    setListing(dir, result.ok ? { state: 'loaded', entries: result.entries } : { state: 'failed' });
    if (!result.ok && dir !== '') collapse(dir);
    if (result.ok) childrenChanged(key, dir, before);
    if (result.ok && dir === '' && restoreOwed === restoreRun) {
      restoreOwed = undefined;
      restoring = restore(key, savedPart.value);
    }
    return undefined;
  }).finally(() => {
    if (requests.get(dir) === request) requests.delete(dir);
  });
  requests.set(dir, request);
  return request;
}

// A folder shows expanded while it and every folder above it are expanded and in their parents' listings; a collapsed folder
// keeps its expanded folders hidden, and so does one that left its parent's listing (files.exclude, a rename).
const showsExpanded = (dir: string): boolean => [...ancestorsOf(dir), dir].every((each) => expanded.value.has(each) && listed(each));

// A hidden folder's listing went stale and main stopped watching it, so each one below dir that shows again is listed again.
function relistShownBelow(dir: string): void {
  for (const below of expanded.value) if (below.startsWith(`${dir}/`) && showsExpanded(below)) void load(below);
}

// An expanded folder that leaves dir's listing stops showing, which main is told; one that comes back shows again.
function childrenChanged(key: string, dir: string, before: Listing | undefined): void {
  if (dir !== '' && !showsExpanded(dir)) return;
  const had = new Set(before?.state === 'loaded' ? before.entries.map((entry) => entry.name) : []);
  for (const child of expanded.value) {
    if (parentOf(child) !== dir) continue;
    const shows = listed(child);
    if (had.has(nameOf(child)) && !shows) collapsedIn(key, [child]);
    if (!had.has(nameOf(child)) && shows) {
      void load(child);
      relistShownBelow(child);
    }
  }
}

function expand(dir: string, report = false): Promise<void> {
  if (expanded.value.has(dir)) return pending.get(dir) ?? Promise.resolve();
  expanded.value.add(dir);
  triggerRef(expanded);
  const loaded = load(dir, report);
  relistShownBelow(dir);
  return loaded;
}

// Whether the folder's loaded listing has the entry; files.exclude keeps some entries out.
function listed(path: string): boolean {
  const listing = listings.value.get(parentOf(path));
  return listing?.state === 'loaded' && listing.entries.some((entry) => entry.name === nameOf(path));
}

// Whether a loaded listing lacks the entry or a folder above it.
const gone = (path: string): boolean => [...ancestorsOf(path), path].some((each) => listings.value.get(parentOf(each))?.state === 'loaded' && !listed(each));

// The place of a current row that is gone, or of the folder hiding it, goes to the next row left, else to the one before it,
// as VS Code's explorer does. That folder may itself be left, and stays current then.
watch(rows, (now, before) => {
  const path = focusedPath.value;
  const at = path ? standInIndex(before.map(placedPath), path) : -1;
  if (!path || at < 0 || !gone(path)) return;
  const left = new Set(now.flatMap((row) => (row.kind === 'entry' ? [row.path] : [])));
  const next = [...before.slice(at), ...before.slice(0, at).reverse()].find((row) => row.kind === 'entry' && left.has(row.path));
  focusedPath.value = next?.kind === 'entry' ? next.path : null;
});

/** Expands every folder above `path` while each is listed and until stopped, as VS Code's explorer walks to a resource; true if the row shows. */
async function expandTo(path: string, stopped: () => boolean): Promise<boolean> {
  await pending.get('');
  for (const dir of ancestorsOf(path)) {
    if (stopped() || !listed(dir)) return false;
    await expand(dir);
  }
  return listed(path);
}

// The folder that stops showing expanded is reported, and main ends the watches of it and of every folder under it.
function collapsedIn(key: string | undefined, dirs: Iterable<string>): void {
  if (key === undefined) return;
  for (const dir of dirs) props.api.filesCollapsed({ projectKey: key, relativePath: dir });
}

function collapse(dir: string): void {
  if (!expanded.value.delete(dir)) return;
  triggerRef(expanded);
  collapsedIn(props.projectKey, [dir]);
}

function collapseAll(): void {
  collapsedIn(props.projectKey, expanded.value);
  expanded.value.clear();
  triggerRef(expanded);
  scrollTo(0);
}

// The renames asked of main, each until the active tab shows under its new path, a move auto-reveal does not follow.
const renames = new Set<{ readonly from: string; readonly to: string }>();

// Forgets every listing and lists the root again, which lists nothing while the folder is not there.
function relist(previousKey = props.projectKey): void {
  restoreRun++;
  restoredKey = undefined;
  collapsedIn(previousKey, expanded.value);
  listings.value = new Map();
  pending = new Map();
  expanded.value = new Set();
  edit.value = null;
  focusedPath.value = null;
  selection.value = NO_SELECTION;
  renames.clear();
  void load('');
}

// Rows the tree is scrolled by, kept while the section is hidden, where the tree has no scroll position.
let scrollRows = 0;
function readScroll(): number {
  const tree = containerProps.ref.value;
  if (tree && !props.collapsed) scrollRows = tree.scrollTop / remPx(ROW_REM);
  return scrollRows;
}
function applyScroll(): void {
  const tree = containerProps.ref.value;
  if (tree && !props.collapsed) tree.scrollTop = scrollRows * remPx(ROW_REM);
}

const depthOf = (path: string): number => path.split('/').length;

// Parents before children, as a restore expands them. Main refuses a whole save for one path it does not take (a name with
// '\' on a POSIX host), so those stay out.
const viewState = (): FilesViewState => ({
  expanded: [...expanded.value].filter(isRelativeFilePath).sort((a, b) => depthOf(a) - depthOf(b)),
  ...(focusedPath.value === null || !isRelativeFilePath(focusedPath.value) ? {} : { focused: focusedPath.value }),
  scrollRows: readScroll(),
});

// The root whose restore finished, and the revision of the saved place it applied, which its saves carry; until then the
// tree holds only part of its place, which is never saved.
let restoredKey: string | undefined;
let restoredRevision = 0;
let restoreRun = 0;
let restoring: Promise<void> = Promise.resolve();
// The restore run held back while the root lists nothing (not there, or its listing failed); its first listing runs it.
let restoreOwed: number | undefined;

function saveState(): void {
  const key = props.projectKey;
  if (key !== undefined && key === restoredKey) props.api.saveViewState({ kind: 'files', key, revision: restoredRevision, state: viewState() });
}

// A saved folder or focused row goes only when its loaded parent lacks it (deleted, or hidden by files.exclude), a folder with
// every folder under it; under a parent that is collapsed or could not be listed it stays, hidden.
async function restore(key: string | undefined, part: { readonly revision: number; readonly state: FilesViewState | null } | undefined): Promise<void> {
  const run = restoreRun;
  const saved = part?.state ?? undefined;
  const stopped = (): boolean => run !== restoreRun;
  await pending.get('');
  if (stopped() || key === undefined) return;
  if (rootListing.value?.state !== 'loaded') {
    restoreOwed = run;
    return;
  }
  const pruned = new Set<string>();
  const folders = saved?.expanded ?? [];
  const deepest = Math.max(0, ...folders.map(depthOf));
  for (let depth = 1; depth <= deepest; depth++) {
    await Promise.all(folders.filter((dir) => depthOf(dir) === depth).map((dir) => {
      const parent = parentOf(dir);
      if (pruned.has(parent)) {
        pruned.add(dir);
        return undefined;
      }
      const shows = parent === '' || expanded.value.has(parent);
      if (shows && listings.value.get(parent)?.state === 'loaded') {
        if (listed(dir)) return expand(dir);
        pruned.add(dir);
        return undefined;
      }
      expanded.value.add(dir);
      triggerRef(expanded);
      return undefined;
    }));
    if (stopped()) return;
  }
  const focused = saved?.focused;
  const focusGone = focused !== undefined && (pruned.has(parentOf(focused)) || (listings.value.get(parentOf(focused))?.state === 'loaded' && !listed(focused)));
  if (focused !== undefined && !focusGone) focusedPath.value = focused;
  scrollRows = saved?.scrollRows ?? 0;
  await nextTick();
  if (stopped()) return;
  applyScroll();
  restoredKey = key;
  restoredRevision = part?.revision ?? 0;
  if (pruned.size > 0 || focusGone) {
    props.api.saveViewState({ kind: 'files', key, revision: restoredRevision, state: { expanded: folders.filter((dir) => !pruned.has(dir)), ...(focusedPath.value ? { focused: focusedPath.value } : {}), scrollRows } });
  }
}

// Main's saved place of the shown root; a part for another root is none.
const savedPart = computed(() => {
  const saved = props.saved ?? undefined;
  return saved?.key === props.projectKey ? saved : undefined;
});

// The saved place applies when the tree shows another root or main changed the root's place (a new revision), never on
// another state push, which would undo what the tree holds since its last save.
watch([() => props.projectKey, () => savedPart.value?.revision], ([key], [previous]) => {
  if (key === previous) {
    relist();
    restoring = restore(key, savedPart.value);
    return;
  }
  // The tree fades in afresh when it shows another folder, so a switch between a worktree and the project folder reads as one.
  const tree = containerProps.ref.value;
  if (tree && previous !== undefined && key !== undefined) {
    tree.classList.remove('d-fade-in');
    void tree.offsetWidth;
    tree.classList.add('d-fade-in');
  }
  if (previous !== undefined && previous === restoredKey) props.api.saveViewState({ kind: 'files', key: previous, revision: restoredRevision, state: viewState() });
  relist(previous);
  restoring = restore(key, savedPart.value);
}, { immediate: true });

watch(() => props.presence, () => {
  relist();
  restoring = restore(props.projectKey, savedPart.value);
});

watch([expanded, focusedPath], saveState);

// A hidden tree lost its scroll position: it comes back once the tree shows, before the active file is revealed.
watch(() => props.collapsed, (collapsed) => {
  if (collapsed) return;
  restoring = restoring.then(async () => {
    await nextTick();
    applyScroll();
  });
});
onBeforeUnmount(() => collapsedIn(props.projectKey, expanded.value));

// No directories named means the exclude settings changed: every listing shown may differ.
const stopChanges = props.api.onFilesChanged((change) => {
  if (change.projectKey !== props.projectKey) return;
  const dirs = change.relativeDirs.length === 0 ? ['', ...expanded.value] : change.relativeDirs;
  for (const dir of dirs) if (dir === '' || showsExpanded(dir)) void load(dir);
});
onBeforeUnmount(stopChanges);

// --- keyboard and focus --------------------------------------------------------------------------------------------

// A row in view stays put. Out of view, 'nearest' scrolls it to the closer edge (keyboard), 'center' to the middle (a
// reveal, VS Code's tree.reveal(item, 0.5)).
function revealIndex(index: number, align: 'nearest' | 'center' = 'nearest'): void {
  const container = containerProps.ref.value;
  if (!container || index < 0) return;
  const height = remPx(ROW_REM);
  const top = index * height;
  const above = top < container.scrollTop;
  if (!above && top + height <= container.scrollTop + container.clientHeight) return;
  if (align === 'center') container.scrollTop = top - Math.max(0, (container.clientHeight - height) / 2);
  else container.scrollTop = above ? top : top + height - container.clientHeight;
  // the list renders for the new scroll with the next tick, not at the scroll event a frame later
  containerProps.onScroll();
}

// The tree itself holds keyboard focus, never a row; focus the app gives it with no row chosen is on the project folder.
function focusTree(): void {
  focusedPath.value ??= '';
  containerProps.ref.value?.focus({ preventScroll: true });
}

function focusRow(path: string, align: 'nearest' | 'center' = 'nearest'): void {
  focusedPath.value = path;
  revealIndex(indexOf(path), align);
  focusTree();
}

// Tab reached the tree before a row was chosen; a press chose its row, or the project folder, before the focus it causes.
function onTreeFocus(): void {
  focusedPath.value ??= entryAt(focusedIndex.value)?.path ?? null;
}

// Counts the user's own choices of a row or of the selection, so a rename, create or open that ends later takes neither from one.
let choices = 0;
// The path of the row the keys act on, '' for none.
const currentPath = (): string => entryAt(focusedIndex.value)?.path ?? '';
// DOM focus shows neither another row nor another selection, so either ends the focus request of an open still loading; a
// double-click's second press and a held Enter change neither.
function choose(path: string): void {
  if (path !== currentPath()) editor.endFocusRequest();
  choices++;
  focusedPath.value = path;
}
function chooseSelection(next: FilesSelection): void {
  editor.endFocusRequest();
  choices++;
  selection.value = next;
}

// Making the project folder current clears the selection, as in VS Code's explorer.
function chooseProjectFolder(): void {
  choose('');
  selection.value = NO_SELECTION;
}

// The row current before the last press on a row, where a Shift+click without an anchor starts its range.
let beforePress: string | undefined;

// A press on a row leaves the selection, which a drag or a menu of its rows needs; the click after it changes it.
function onPress(event: MouseEvent): void {
  dragNotice.value = '';
  menuPlace = undefined;
  if (!(event.target instanceof Element)) return;
  const path = event.target.closest<HTMLElement>('[data-tree-path]')?.dataset.treePath;
  if (path !== undefined) {
    beforePress = chosenRow()?.path;
    choose(path);
  } else if (onEmptySpace(event)) chooseProjectFolder();
}

// The scrollbar's events target the tree too; clientLeft holds a scrollbar on the left.
function onEmptySpace(event: MouseEvent): boolean {
  const tree = containerProps.ref.value;
  if (!tree || (event.target !== tree && event.target !== tree.firstElementChild)) return false;
  const x = event.clientX - tree.getBoundingClientRect().left - tree.clientLeft;
  return x >= 0 && x < tree.clientWidth;
}

function entryAt(index: number): Extract<TreeRow, { kind: 'entry' }> | undefined {
  const row = rows.value[index];
  return row?.kind === 'entry' ? row : undefined;
}

// Undefined while the project folder is current, or while the first row only stands in for one not chosen yet.
const chosenRow = (): Extract<TreeRow, { kind: 'entry' }> | undefined => (focusedPath.value === null ? undefined : entryAt(focusedIndex.value));

function entryNear(index: number): Extract<TreeRow, { kind: 'entry' }> | undefined {
  const clamped = Math.min(Math.max(index, 0), rows.value.length - 1);
  return entryAt(clamped) ?? entryAt(clamped + 1) ?? entryAt(clamped - 1);
}

function chooseInView(path: string): void {
  choose(path);
  revealIndex(indexOf(path));
}

// A plain move takes the anchor along, so the next Shift range starts there.
function moveTo(path: string): void {
  selection.value = withAnchor(selection.value, path);
  chooseInView(path);
}

// From the anchor, else from `current`; with neither the range starts at `path` itself, as in VS Code's changeSelection.
function selectRangeTo(path: string, current: string | undefined): void {
  chooseSelection(selectRange(selection.value, shownPaths.value, path, current ?? path));
  announceCount();
}

function step(index: number, extend = false): void {
  const path = entryNear(index)?.path;
  if (path === undefined) return;
  if (extend) {
    selectRangeTo(path, entryAt(focusedIndex.value)?.path);
    chooseInView(path);
  } else moveTo(path);
}

function toggleRow(path: string): void {
  chooseSelection(toggleSelected(selection.value, path));
  choose(path);
  announceCount();
}

function selectEveryRow(): void {
  chooseSelection(selectAll(selection.value, shownPaths.value));
  announceCount();
}

const isMenuKey = (event: KeyboardEvent): boolean => event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

// Windows sends a contextmenu event for a menu key's release unless the release is handled; its press opened the menu.
function onKeyup(event: KeyboardEvent): void {
  if (!edit.value && isMenuKey(event)) event.preventDefault();
}

// Ctrl on Windows and Linux, Cmd on macOS.
const modHeld = (event: KeyboardEvent | MouseEvent): boolean => (props.platform === 'darwin' ? event.metaKey : event.ctrlKey);
const selectsAll = (event: KeyboardEvent): boolean => isLetterKey(event, 'a') && modHeld(event) && !event.shiftKey && !event.altKey;
// Ctrl+Space everywhere (on macOS it often switches input sources), and VS Code's list.toggleSelection, Ctrl+Shift+Enter (Cmd on macOS).
const togglesRow = (event: KeyboardEvent): boolean =>
  (event.key === ' ' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) || (event.key === 'Enter' && modHeld(event) && event.shiftKey && !event.altKey);
// Delete, and on macOS VS Code's explorer binding Cmd+Backspace.
const deletes = (event: KeyboardEvent): boolean => event.key === 'Delete' || (props.platform === 'darwin' && event.key === 'Backspace' && event.metaKey);

/** Escape ends a pending cut first, then clears the selection; false when there is neither. */
function runEscape(): boolean {
  if (cut.value?.projectKey === props.projectKey) {
    void props.api.clearFilesClipboard();
    return true;
  }
  if (selection.value.paths.size === 0) return false;
  chooseSelection(NO_SELECTION);
  announceCount();
  return true;
}

/** Deletes what the current row stands for, which comes back into view; false when there is nothing to delete. */
function runDelete(): boolean {
  const entries = placeOf(currentPath())?.entries;
  if (!entries?.relativePaths.length) return false;
  void remove(entries);
  revealIndex(focusedIndex.value);
  return true;
}

function onKeydown(event: KeyboardEvent): void {
  dragNotice.value = '';
  menuPlace = undefined;
  if (edit.value) return;
  const index = focusedIndex.value;
  const row = entryAt(index);
  if (isMenuKey(event)) {
    event.preventDefault();
    revealIndex(index);
    void nextTick(() => (row ? openMenu(row, document.getElementById(rowId(index))?.getBoundingClientRect()) : openRootMenu(containerProps.ref.value?.getBoundingClientRect())));
    return;
  }
  const page = Math.max(1, Math.floor((containerProps.ref.value?.clientHeight ?? 0) / remPx(ROW_REM)) - 1);
  switch (event.key) {
    case 'Escape':
      if (!runEscape()) return;
      break;
    case 'ArrowDown': step(index + 1, event.shiftKey); break;
    case 'ArrowUp': step(index - 1, event.shiftKey); break;
    case 'PageDown': step(index + page, event.shiftKey); break;
    case 'PageUp': step(index - page, event.shiftKey); break;
    case 'Home': step(0, event.shiftKey); break;
    case 'End': step(rows.value.length - 1, event.shiftKey); break;
    default:
      if (selectsAll(event)) selectEveryRow();
      else if (deletes(event) ? !runDelete() : !row || !runRowKey(event, row, index)) return;
  }
  event.preventDefault();
}

/** The keys that act on the current row, which comes back into view; false for any other key. */
function runRowKey(event: KeyboardEvent, row: Extract<TreeRow, { kind: 'entry' }>, index: number): boolean {
  // Shift+Alt+F: VS Code's Find in Folder... on a folder row of the explorer.
  if (row.directory && event.code === 'KeyF' && event.shiftKey && event.altKey && !event.ctrlKey && !event.metaKey) {
    const folder = fileRef(row.path);
    if (folder) void props.api.findInFolder(folder);
    return true;
  }
  switch (event.key) {
    case 'ArrowRight':
      if (!row.directory) return false;
      if (row.expanded) {
        step(index + 1);
        return true;
      }
      void expand(row.path, true);
      break;
    case 'ArrowLeft':
      if (!row.directory || !row.expanded) {
        if (!row.path.includes('/')) return false;
        moveTo(parentOf(row.path));
        return true;
      }
      collapse(row.path);
      break;
    case 'Enter':
    case ' ':
      if (togglesRow(event)) toggleRow(row.path);
      else if (event.ctrlKey || event.metaKey || event.altKey) return false;
      else activate(row);
      break;
    case 'F2': startRename(row.path); break;
    default: return false;
  }
  revealIndex(index);
  return true;
}

// --- actions --------------------------------------------------------------------------------------------------------

const fileRef = (relativePath: string): FileRef | undefined => (props.projectKey === undefined ? undefined : { projectKey: props.projectKey, relativePath });
// Whether the tree still shows the root an action started in, which a root switch may change at any await.
const isShown = (ref: Pick<FileRef, 'projectKey'>): boolean => ref.projectKey === props.projectKey;
const isDirectory = (path: string): boolean => rows.value.some((row) => row.kind === 'entry' && row.path === path && row.directory);

// What Delete, Cut and Copy take and the folder Paste fills, for an action on one row or, at '', on the project folder.
interface Place {
  readonly entries: FileRefs;
  readonly folder: FileRef;
}
function placeOf(path: string): Place | undefined {
  const folder = fileRef(path === '' || isDirectory(path) ? path : parentOf(path));
  return folder && { entries: { projectKey: folder.projectKey, relativePaths: targetsOf(path) }, folder };
}

const isMarkdown = (path: string): boolean => /\.md$/i.test(path);
// Only a file the preview's serve policy would serve: a dot folder's page would only fail to load.
const previewsAsHtml = (path: string): boolean => /\.html?$/i.test(path) && isServablePreviewPath(path);

// An open the tree asked for whose tab has not shown yet: `choices` at the ask, and the tab once main answered, which it does
// before it sends the state that shows it.
interface TreeOpen {
  readonly file: FileRef;
  readonly asked: number;
  tabId?: string;
}
const opens = new Set<TreeOpen>();

async function open(file: FileRef, options: { as?: 'preview' | 'source'; preserveFocus?: boolean } = {}, asked = choices): Promise<boolean> {
  const own: TreeOpen = { file, asked };
  opens.add(own);
  const result = await props.api.openEditor({ ...file, ...(isMarkdown(file.relativePath) ? { as: 'preview' as const } : {}), ...options });
  // no change of the active tab follows for one active already
  if (!result.ok || editor.activeTab.value?.id === result.tabId) opens.delete(own);
  else own.tabId = result.tabId;
  return result.ok;
}

/**
 * Takes the tree's opens of the tab active now and gives `choices` at the newest ask; undefined for a tab the tree did not
 * open. An open main has not answered yet counts by its file and stays, since its answer still names the tab.
 */
function takeOpens(tab: ShellEditorTab): number | undefined {
  const own = [...opens].filter((each) => (each.tabId === undefined ? each.file.projectKey === tab.projectKey && each.file.relativePath === tab.relativePath : each.tabId === tab.id));
  for (const each of own) if (each.tabId === tab.id) opens.delete(each);
  return own.length === 0 ? undefined : Math.max(...own.map((each) => each.asked));
}

// Main showed the tab behind one the user went to later (OpenFocus): its next activation is no longer the tree's open.
watch(() => editor.state.value, (state) => {
  if (!state) return;
  for (const own of opens) if (own.tabId !== undefined && own.tabId !== state.activeTabId && state.tabs.some((tab) => tab.id === own.tabId)) opens.delete(own);
});

function activate(row: Extract<TreeRow, { kind: 'entry' }>): void {
  selection.value = selectOnly(row.path);
  choose(row.path);
  const file = fileRef(row.path);
  if (row.directory && row.expanded) collapse(row.path);
  else if (row.directory) void expand(row.path, true);
  else if (file) void open(file);
}

// Shift ranges and wins over Ctrl (Cmd on macOS), which toggles; neither opens the row. A plain click selects it alone and opens it.
function onRowClick(event: MouseEvent, row: Extract<TreeRow, { kind: 'entry' }>): void {
  if (event.shiftKey) {
    selectRangeTo(row.path, beforePress);
    choose(row.path);
  } else if (modHeld(event)) toggleRow(row.path);
  else activate(row);
}

// The Edit menu's Select All runs Blink's SelectAll, which fires a cancelable selectstart at the body: while the tree has focus it
// selects rows, not text. A selectstart inside the tree is a pointer starting a text selection, which stays as it is.
function onSelectStart(event: Event): void {
  const container = containerProps.ref.value;
  if (!container || edit.value || !container.contains(document.activeElement) || (event.target instanceof Node && container.contains(event.target))) return;
  event.preventDefault();
  selectEveryRow();
}
document.addEventListener('selectstart', onSelectStart);
onBeforeUnmount(() => document.removeEventListener('selectstart', onSelectStart));

// New entries go into the focused folder, or the focused file's folder, as in VS Code.
function targetDir(): string {
  const row = chosenRow();
  if (!row) return '';
  return row.directory ? row.path : parentOf(row.path);
}

async function startCreate(mode: 'newFile' | 'newFolder', folder = fileRef(targetDir())): Promise<void> {
  if (!folder || !isShown(folder)) return;
  const dir = folder.relativePath;
  if (props.collapsed) emit('expand');
  if (dir !== '') await expand(dir, true);
  // The box renders only inside a listed, expanded folder; main has reported a listing that failed.
  if (!isShown(folder) || (dir !== '' && (listings.value.get(dir)?.state !== 'loaded' || !expanded.value.has(dir)))) return;
  edit.value = { mode, parentDir: dir };
  editName.value = '';
  editTouched.value = false;
}

// The box holds the real name, never its escapes, which a commit would write as the new name (VS Code's explorerViewer.ts).
function startRename(path: string): void {
  edit.value = { mode: 'rename', path };
  editName.value = nameOf(path);
  editTouched.value = false;
}

// The names already in the box's folder, the renamed entry's own excluded; main checks the disk again on commit.
const editSiblings = computed<readonly string[]>(() => {
  const current = edit.value;
  if (!current) return [];
  const listing = listings.value.get(current.mode === 'rename' ? parentOf(current.path) : current.parentDir);
  const own = current.mode === 'rename' ? nameOf(current.path) : undefined;
  return listing?.state === 'loaded' ? listing.entries.flatMap((entry) => (entry.name === own ? [] : [entry.name])) : [];
});
const editProblem = computed(() => (edit.value ? fileNameProblem(editName.value.trim(), editSiblings.value, props.projectPlatform) : undefined));
// Shown once the user has typed or pressed Enter, so a new entry's empty box opens without an error.
const editMessage = computed(() => (editTouched.value && editProblem.value ? t(`files.error.${editProblem.value}`, { name: visibleText(editName.value.trim()) }) : null));

// The input row renders inside the virtual list's v-for, so it is found in the list rather than through a template ref.
const editInput = (): HTMLInputElement | null => containerProps.ref.value?.querySelector<HTMLInputElement>('[data-testid="files-edit-input"]') ?? null;
let choicesAtEdit = 0;
watch(edit, (current) => {
  if (!current) return;
  choicesAtEdit = choices;
  void nextTick(() => {
    const index = rows.value.findIndex((row) => row.kind === 'input');
    revealIndex(index);
    void nextTick(() => {
      const input = editInput();
      input?.focus();
      // A rename selects the name without its extension, as VS Code does.
      const dot = current.mode === 'rename' ? editName.value.lastIndexOf('.') : -1;
      input?.setSelectionRange(0, dot > 0 ? dot : editName.value.length);
    });
  });
});

// The box that lost focus, which finishEdit closes in the next task: a click may collapse its folder before then.
let leaving: TreeEdit | null = null;

// An open box holds the tree's keys, so one whose entry or folder left the tree closes; its input is still there until the render.
watch(rows, (now) => {
  if (!edit.value || edit.value === leaving || now.some((row) => row.kind === 'input')) return;
  const input = editInput();
  const focused = input !== null && document.activeElement === input;
  edit.value = null;
  editTouched.value = false;
  if (focused) focusTree();
});

/**
 * Closes the box as VS Code's explorer does (explorerViewer.ts): Enter commits a valid name and does nothing while it is
 * invalid, Escape cancels, and leaving the box commits a valid name and cancels an invalid one. Leaving the box moved focus
 * elsewhere, so only Enter and Escape give it back to the tree. Main checks the disk again and tells the user when it refuses.
 */
async function finishEdit(how: 'enter' | 'escape' | 'blur'): Promise<void> {
  const current = edit.value;
  const folder = current && fileRef(current.mode === 'rename' ? parentOf(current.path) : current.parentDir);
  if (!folder) return;
  if (how === 'enter' && editProblem.value) {
    editTouched.value = true;
    return;
  }
  const name = editName.value.trim();
  const commit = how !== 'escape' && !editProblem.value && !(current.mode === 'rename' && name === nameOf(current.path));
  const refocus = how !== 'blur';
  const before = choicesAtEdit;
  edit.value = null;
  editTouched.value = false;
  if (refocus) {
    if (current.mode === 'rename') focusedPath.value = current.path;
    focusTree();
  }
  if (!commit) return;
  const { projectKey } = folder;
  const rename = current.mode === 'rename' ? { from: current.path, to: childPath(folder.relativePath, name) } : undefined;
  if (rename) renames.add(rename);
  const result = current.mode === 'rename'
    ? await props.api.renameFile({ projectKey, relativePath: current.path, newName: name })
    : await props.api.createFile({ projectKey, relativeDir: current.parentDir, name, kind: current.mode === 'newFolder' ? 'dir' : 'file' });
  if (rename && !result.ok) renames.delete(rename);
  if (!result.ok || !isShown(folder)) return;
  await load(folder.relativePath);
  if (!isShown(folder)) return;
  if (choices === before) {
    focusedPath.value = result.relativePath;
    selection.value = selectOnly(result.relativePath);
    if (refocus) revealIndex(indexOf(result.relativePath));
  }
  if (current.mode === 'newFile') await open({ projectKey, relativePath: result.relativePath }, refocus && choices === before ? {} : { preserveFocus: true }, before);
}

function onEditKeydown(event: KeyboardEvent): void {
  event.stopPropagation();
  if (event.key === 'Enter') {
    event.preventDefault();
    void finishEdit('enter');
  } else if (event.key === 'Escape') {
    event.preventDefault();
    void finishEdit('escape');
  }
}

// VS Code waits a tick, so focus that comes straight back to the box keeps it open.
function onEditBlur(event: FocusEvent): void {
  const box = event.target;
  const current = edit.value;
  leaving = current;
  setTimeout(() => {
    if (leaving === current) leaving = null;
    if (edit.value !== current || (document.hasFocus() && document.activeElement === box)) return;
    void finishEdit('blur');
  });
}

// Main asks once for all of them; the paths are targetsOf's, none inside another.
async function remove(entries: FileRefs): Promise<void> {
  const result = await props.api.deleteFiles(entries);
  // A failure main reported may still have changed the disk (a folder trashed in part, an entry already gone).
  if (isShown(entries) && (result.ok || result.reason !== 'cancelled')) await Promise.all([...new Set(entries.relativePaths.map(parentOf))].map((dir) => load(dir)));
}

type MenuRect = DOMRect | { left: number; top: number; width: number; height: number };
const menuAnchor = (rect: MenuRect) => ({ x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height });

// The place an open menu acts on, for the clipboard event main sends the tree for its Cut, Copy or Paste pick. The event and
// the menu's answer come over separate channels, so either may be first; a pick main could not run is answered as a dismissal.
let menuPlace: Place | undefined;

/** Shows a menu that acts on `place`; the id of the item picked, if any. */
async function askMenu(place: Place, menu: Omit<Extract<OverlayRequest, { kind: 'menu' }>, 'kind'>): Promise<string | undefined> {
  menuPlace = place;
  const answer = await props.api.requestOverlay({ kind: 'menu', ...menu });
  const picked = answer.kind === 'menu' ? answer.itemId : undefined;
  const eventFollows = menu.items.some((item) => item.kind === 'item' && item.id === picked && item.clipboard !== undefined);
  if (menuPlace === place && !eventFollows) menuPlace = undefined;
  return picked;
}

// The menu of a row: its own, or the selection's when the row is selected among several, which acts on the entries left once
// those inside a selected folder go, so a folder and a file in it are one entry; its mention takes that file too.
async function openMenu(row: Extract<TreeRow, { kind: 'entry' }>, rect: MenuRect | undefined): Promise<void> {
  if (!rect) return;
  choose(row.path);
  const place = placeOf(row.path);
  if (!place) return;
  if (actionTargets(selection.value, shownPaths.value, row.path).length > 1) await openSelectionMenu(place, filesOf(row.path), rect);
  else await openRowMenu(row, place, rect);
}

// Only the actions that act on several entries; files: what its mention takes.
async function openSelectionMenu(place: Place, files: readonly string[], rect: MenuRect): Promise<void> {
  const targets = place.entries.relativePaths;
  const parents = new Set(targets.map(parentOf));
  const count = targets.length;
  const folder = parents.size === 1 ? [...parents][0]! : undefined;
  const picked = await askMenu(place, {
    label: t('files.menu.labelMany', count, { named: { count } }),
    caption: folder === undefined
      ? t('files.menu.captionMany', count, { named: { count } })
      : t('files.menu.captionIn', count, { named: { count, folder: folder === '' ? props.projectName : visibleText(folder) } }),
    anchor: menuAnchor(rect),
    items: [
      ...(files.length > 0 ? [mentionItem(t('files.menu.mentionMany', files.length, { named: { count: files.length } })), separator] : []),
      ...clipboardItems(true),
      separator,
      ...(props.remote ? [downloadItem(), separator] : []),
      deleteItem(),
      separator,
      ...copyPathItems(),
    ],
  });
  await runOnEntries(picked, place.entries, files);
}

// The picks one row's menu and the selection's share; files: what a mention takes.
async function runOnEntries(itemId: string | undefined, entries: FileRefs, files: readonly string[]): Promise<void> {
  switch (itemId) {
    case 'mention': await props.api.mentionFiles({ projectKey: entries.projectKey, relativePaths: files }); break;
    case 'download': await props.api.downloadFiles(entries); break;
    case 'delete': await remove(entries); break;
    case 'copyPath': await props.api.copyFilePaths(entries, false); break;
    case 'copyRelativePath': await props.api.copyFilePaths(entries, true); break;
  }
}

const separator: OverlayMenuItem = { kind: 'separator' };
const mentionItem = (label: string): OverlayMenuItem => ({ kind: 'item', id: 'mention', label, icon: 'at-sign', shortcut: t('files.menu.drag') });
const deleteItem = (): OverlayMenuItem => ({ kind: 'item', id: 'delete', label: props.trash ? t('files.menu.delete') : t('files.menu.deletePermanently'), icon: 'trash-2', shortcut: props.platform === 'darwin' ? '⌘⌫' : 'Del', danger: true });
const copyPathItems = (): OverlayMenuItem[] => [
  { kind: 'item', id: 'copyPath', label: t('files.menu.copyPath'), icon: 'copy' },
  { kind: 'item', id: 'copyRelativePath', label: t('files.menu.copyRelativePath'), icon: 'copy' },
];

// Its picks act on `file` and `place`, never on what the tree shows by then, which may be another root.
async function openRowMenu(row: Extract<TreeRow, { kind: 'entry' }>, place: Place, rect: MenuRect): Promise<void> {
  const file: FileRef = { projectKey: place.entries.projectKey, relativePath: row.path };
  type Icon = Extract<OverlayMenuItem, { kind: 'item' }>['icon'];
  const item = (id: string, label: string, icon: Icon, shortcut?: string): OverlayMenuItem => ({ kind: 'item', id, label, ...(icon ? { icon } : {}), ...(shortcut ? { shortcut } : {}) });
  const markdown = isMarkdown(row.path);
  // A file of an open repository has Open Timeline (VS Code's explorer files.openTimeline); main resolves its repository.
  const resource = row.directory ? null : await resourceOf(file);
  // the items below follow the shown root's props
  if (!isShown(file)) return;
  const items: OverlayMenuItem[] = row.directory
    ? [
        item('newFile', t('files.newFile'), 'file-plus'),
        item('newFolder', t('files.newFolder'), 'folder-plus'),
        copyHereItem(),
        separator,
        item('findInFolder', t('files.menu.findInFolder'), 'search', props.platform === 'darwin' ? '⇧⌥F' : 'Shift+Alt+F'),
        item('openAsProject', t('files.menu.openAsProject'), 'folder-plus'),
        separator,
      ]
    : [
        ...(markdown
          ? [item('openPreview', t('files.menu.openPreview'), 'eye', t('files.menu.click')), item('openSource', t('files.menu.openSource'), 'code')]
          : [
              item('open', t('files.menu.open'), 'file', t('files.menu.click')),
              ...(previewsAsHtml(row.path) ? [item('openPreview', t('files.menu.openPreview'), 'eye')] : []),
            ]),
        item('focusOverlay', t('files.menu.focusOverlay'), 'maximize-2'),
        mentionItem(t('files.menu.mention')),
        ...(resource ? [item('openTimeline', t('files.menu.openTimeline'), 'history')] : []),
        separator,
      ];
  items.push(
    ...clipboardItems(true),
    separator,
    ...(props.remote ? [downloadItem(), separator] : []),
    item('rename', t('files.menu.rename'), 'pencil', 'F2'),
    deleteItem(),
    separator,
    ...copyPathItems(),
    item('reveal', t('files.menu.reveal'), 'folder-search'),
  );
  const picked = await askMenu(place, {
    label: t('files.menu.label', { name: visibleText(row.name) }),
    caption: visibleText(row.path),
    anchor: menuAnchor(rect),
    items: tidyMenu(items),
  });
  switch (picked) {
    case 'open': await open(file); break;
    case 'openPreview': await open(file, { as: 'preview' }); break;
    case 'openSource': await open(file, { as: 'source' }); break;
    case 'focusOverlay': if (await open(file)) await editor.setFocusOverlay(true); break;
    case 'newFile':
    case 'newFolder': await startCreate(picked, place.folder); break;
    case 'findInFolder': await props.api.findInFolder(file); break;
    case 'openAsProject': await props.api.openAsProject(file); break;
    case 'rename': if (isShown(file)) startRename(row.path); break;
    case 'reveal': await props.api.revealFile(file); break;
    case 'openTimeline': if (resource) await props.api.scm.run({ op: 'openTimeline', repoId: resource.repoId, path: resource.path }); break;
    case 'copyHere': await pickCopyIn(place.folder); break;
    default: await runOnEntries(picked, place.entries, [row.path]);
  }
}

// Main runs a pick of these on the focused tree, as the cut, copy and paste events Ctrl+X, C and V send (Cmd on macOS).
function clipboardItems(onEntry: boolean): OverlayMenuItem[] {
  const key = (letter: string): string => (props.platform === 'darwin' ? `⌘${letter}` : `Ctrl+${letter}`);
  const paste: OverlayMenuItem = { kind: 'item', id: 'paste', label: t('files.menu.paste'), icon: 'clipboard-paste', shortcut: key('V'), clipboard: 'paste', ...(unsupportedText.value ? { disabled: true } : {}) };
  if (!onEntry) return [paste];
  return [
    { kind: 'item', id: 'cut', label: t('files.menu.cut'), icon: 'scissors', shortcut: key('X'), clipboard: 'cut' },
    { kind: 'item', id: 'copy', label: t('files.menu.copy'), icon: 'copy', shortcut: key('C'), clipboard: 'copy' },
    paste,
  ];
}

const unsupportedItem = (): Partial<Extract<OverlayMenuItem, { kind: 'item' }>> => (unsupportedText.value ? { disabled: true, disabledReason: t('files.menu.transfersUnsupported') } : {});

const downloadItem = (): OverlayMenuItem => ({
  kind: 'item',
  id: 'download',
  label: t('files.menu.download'),
  icon: 'download',
  ...(props.offline ? { disabled: true, disabledReason: t('files.menu.offline') } : unsupportedItem()),
});

const copyHereItem = (): OverlayMenuItem => ({ kind: 'item', id: 'copyHere', label: t('files.menu.copyHere'), icon: 'folder-input', ...unsupportedItem() });

// The project folder's menu, on the tree's empty space, or from the keyboard on a tree with no rows.
async function openRootMenu(rect: MenuRect | undefined): Promise<void> {
  const place = placeOf('');
  if (!place || !rect) return;
  const picked = await askMenu(place, {
    label: t('files.menu.label', { name: props.projectName }),
    anchor: menuAnchor(rect),
    items: [
      { kind: 'item', id: 'newFile', label: t('files.newFile'), icon: 'file-plus' },
      { kind: 'item', id: 'newFolder', label: t('files.newFolder'), icon: 'folder-plus' },
      copyHereItem(),
      { kind: 'separator' },
      ...clipboardItems(false),
    ],
  });
  switch (picked) {
    case 'newFile':
    case 'newFolder': await startCreate(picked, place.folder); break;
    case 'copyHere': await pickCopyIn(place.folder); break;
  }
}

function onTreeContextMenu(event: MouseEvent): void {
  if (!onEmptySpace(event)) return;
  event.preventDefault();
  chooseProjectFolder();
  void openRootMenu({ left: event.clientX, top: event.clientY, width: 0, height: 0 });
}

// --- copy in, move and the Files clipboard --------------------------------------------------------------------------

// A folder that took a transfer opens, so what arrives shows; main's FilesChanged refreshes it.
async function revealArrival(folder: FileRef, start: Promise<FilesTransferStartResult | FilesPasteResult>): Promise<void> {
  if ((await start).ok && folder.relativePath !== '' && isShown(folder)) await expand(folder.relativePath);
}

async function pickCopyIn(folder: FileRef | undefined): Promise<void> {
  if (folder) await revealArrival(folder, props.api.pickFilesToCopyIn(folder));
}

// OS files from a drop or a paste: main checks each path, and refuses those with none (a web page's image), counted.
async function copyIn(files: readonly File[], folder: FileRef, origin: 'drop' | 'paste'): Promise<void> {
  if (files.length === 0) return;
  const found = props.api.pathsForFiles(files);
  const paths = found.filter((path) => path !== '');
  await revealArrival(folder, props.api.copyFilesIn({ projectKey: folder.projectKey, relativeDir: folder.relativePath, paths, withoutPath: found.length - paths.length, origin }));
}

// The window's cut entries, whose rows show dimmed.
const cut = shallowRef<FileRefs | undefined>();
const stopClipboard = props.api.onFilesClipboardChanged((change) => {
  cut.value = change.cut;
});
onBeforeUnmount(stopClipboard);
const cutPaths = computed(() => new Set(cut.value !== undefined && cut.value.projectKey === props.projectKey ? cut.value.relativePaths : []));
const isCut = (path: string): boolean => cutPaths.value.has(path);

// The place a clipboard event acts on: the menu's whose pick sent it, else the current row's; undefined in the name box.
function clipboardPlace(event: ClipboardEvent): Place | undefined {
  const held = menuPlace;
  menuPlace = undefined;
  return event.target instanceof HTMLInputElement ? undefined : (held ?? placeOf(currentPath()));
}

// Cancelled with no data, which empties the OS clipboard: the next paste takes these rows, not files copied earlier in Explorer.
function onClipboardSet(event: ClipboardEvent, op: 'cut' | 'copy'): void {
  const refs = clipboardPlace(event)?.entries;
  if (!refs?.relativePaths.length) return;
  event.preventDefault();
  void props.api.setFilesClipboard({ op, refs });
}

// OS files on the clipboard first, else the Files clipboard.
function onPaste(event: ClipboardEvent): void {
  const folder = clipboardPlace(event)?.folder;
  if (!folder) return;
  event.preventDefault();
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length > 0) void copyIn(files, folder, 'paste');
  else void revealArrival(folder, props.api.pasteFiles({ toDir: folder }));
}

// --- drop target ------------------------------------------------------------------------------------------------------

const HOVER_OPEN_MS = 800;
// The folder a drop lands in while an accepted drag is over the tree: '' is the project folder; null, no drag.
const dropTarget = ref<string | null>(null);
// What the drop will do, which the hint under the pointer names, as the dropEffect tells the OS.
const dropCopies = ref(true);
// An accepted drag kind over a project whose host cannot copy files: the hint says why nothing lands.
const dropRefused = ref(false);
// Why the last dragstart was cancelled, shown in the hint until the next key, pointer press or drag in the tree or its blur.
const dragNotice = ref('');
const hintRefused = computed(() => dropRefused.value || dragNotice.value !== '');
const dropHint = computed(() => {
  if (dragNotice.value) return dragNotice.value;
  if (dropRefused.value) return unsupportedText.value;
  const target = dropTarget.value;
  if (target === null) return '';
  return t(dropCopies.value ? 'files.drop.copy' : 'files.drop.move', { folder: target === '' ? props.projectName : visibleText(target) });
});
// This tree's own drag, set at dragstart: a row drop is taken only while it is live and its payload is exactly this one.
interface RowDrag extends FileDragPayload {
  readonly sources: ReadonlySet<string>;
  readonly parents: ReadonlySet<string>;
}
let rowDrag: RowDrag | null = null;
const sameDrag = (payload: FileDragPayload, own: RowDrag): boolean =>
  payload.projectKey === own.projectKey && payload.relativePaths.length === own.relativePaths.length && payload.relativePaths.every((path, index) => path === own.relativePaths[index]);
let hoverOpen: { readonly path: string; readonly timer: ReturnType<typeof setTimeout> } | undefined;
const autoScroll = useDragAutoScroll(containerProps.ref);

// OS files and Files rows only: an editor tab or a source control row carries FILE_DRAG_MIME alone and stays a chat mention.
function dragKind(event: DragEvent): 'row' | 'files' | undefined {
  const types = event.dataTransfer?.types ?? [];
  if (types.includes(FILES_ROW_DRAG_MIME)) return 'row';
  return types.includes('Files') ? 'files' : undefined;
}

const copyHeld = (event: DragEvent): boolean => (props.platform === 'darwin' ? event.altKey : event.ctrlKey);

// The row under the pointer, read from the DOM: a folder row is the one with aria-expanded.
function rowUnder(event: DragEvent): { readonly path: string; readonly directory: boolean; readonly expanded: boolean } | undefined {
  const element = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tree-path]') : null;
  const path = element?.dataset.treePath;
  if (!element || path === undefined) return undefined;
  const expanded = element.getAttribute('aria-expanded');
  return { path, directory: expanded !== null, expanded: expanded === 'true' };
}

// Rows never go into a folder among them or inside one, and a move needs a row not already in the folder; main refuses those too.
function droppable(drag: RowDrag, target: string, copy: boolean): boolean {
  if (drag.projectKey !== props.projectKey) return true;
  if (drag.sources.has(target) || ancestorsOf(target).some((dir) => drag.sources.has(dir))) return false;
  return copy || drag.parents.size > 1 || !drag.parents.has(target);
}

function stopHoverOpen(): void {
  if (hoverOpen) clearTimeout(hoverOpen.timer);
  hoverOpen = undefined;
}

// A closed folder held under a drag opens, as VS Code's explorer does.
function holdToOpen(path: string | undefined): void {
  if (hoverOpen?.path === path) return;
  stopHoverOpen();
  const folder = path === undefined ? undefined : fileRef(path);
  if (!folder) return;
  hoverOpen = {
    path: folder.relativePath,
    timer: setTimeout(() => {
      hoverOpen = undefined;
      if (isShown(folder)) void expand(folder.relativePath, true);
    }, HOVER_OPEN_MS),
  };
}

function clearDrop(): void {
  dropTarget.value = null;
  dropRefused.value = false;
  stopHoverOpen();
  autoScroll.stop();
}

function onTreeDragOver(event: DragEvent): void {
  const kind = dragKind(event);
  // Another app or page can put FILES_ROW_DRAG_MIME on its own drag: only this tree's live row drag is taken.
  if (!kind || (kind === 'row' && !rowDrag) || props.projectKey === undefined || !event.dataTransfer) return;
  dragNotice.value = '';
  // Before the drop checks: a spot that takes no drop still scrolls on to one that does.
  autoScroll.onDragOver(event);
  if (unsupportedText.value) {
    stopHoverOpen();
    dropTarget.value = null;
    dropRefused.value = true;
    event.dataTransfer.dropEffect = 'none';
    return;
  }
  const under = rowUnder(event);
  const target = !under ? '' : under.directory ? under.path : parentOf(under.path);
  const copy = kind === 'files' || copyHeld(event);
  if (kind === 'row' && rowDrag && !droppable(rowDrag, target, copy)) {
    stopHoverOpen();
    dropTarget.value = null;
    event.dataTransfer.dropEffect = 'none';
    return;
  }
  holdToOpen(under?.directory && !under.expanded ? under.path : undefined);
  event.preventDefault();
  event.dataTransfer.dropEffect = copy ? 'copy' : 'move';
  dropCopies.value = copy;
  dropTarget.value = target;
}

function onTreeDragLeave(event: DragEvent): void {
  if (!containerProps.ref.value?.contains(event.relatedTarget as Node | null)) clearDrop();
}

function onTreeDrop(event: DragEvent): void {
  const kind = dragKind(event);
  const target = dropTarget.value;
  const toDir = target === null ? undefined : fileRef(target);
  clearDrop();
  if (!kind || target === null || !toDir || !event.dataTransfer) return;
  if (kind === 'files') {
    event.preventDefault();
    void copyIn(Array.from(event.dataTransfer.files), toDir, 'drop');
    return;
  }
  const copy = copyHeld(event);
  const payload = parseFileDragPayload(event.dataTransfer.getData(FILES_ROW_DRAG_MIME));
  const own = rowDrag;
  if (!payload || !own || !sameDrag(payload, own) || !droppable(own, target, copy)) return;
  event.preventDefault();
  rowDrag = null;
  const from: FileRefs = { projectKey: own.projectKey, relativePaths: own.relativePaths };
  void revealArrival(toDir, props.api.dropFilesRow({ from, toDir, copy }));
}

function onRowDragEnd(): void {
  rowDrag = null;
  clearDrop();
}

onBeforeUnmount(stopHoverOpen);

// The transfer row's Cancel left with focus on it: the tree takes it back.
function takeFocusBack(): void {
  focusTree();
  revealIndex(focusedIndex.value);
}

// Open Timeline is the one item that needs the lookup: when it fails the menu still opens, without that item.
async function resourceOf(file: FileRef): Promise<ScmResource | null> {
  try {
    return await props.api.scm.resource({ projectKey: file.projectKey, relativePath: file.relativePath });
  } catch (error) {
    console.error('[files] looking up the file\'s repository failed', error);
    return null;
  }
}

function onContextMenu(event: MouseEvent, row: Extract<TreeRow, { kind: 'entry' }>): void {
  event.preventDefault();
  void openMenu(row, { left: event.clientX, top: event.clientY, width: 0, height: 0 });
}

// Dragging a row carries its targets: onto a folder of Files they move or copy, and the files a mention takes, dropped on the
// chat composer, become mentions (core resolves them). Folders never go on FILE_DRAG_MIME.
const dragImage = ref<HTMLElement | null>(null);
const dragLabel = ref('');
const dragMention = ref(false);
function onDragStart(event: DragEvent, row: Extract<TreeRow, { kind: 'entry' }>): void {
  dragNotice.value = '';
  const key = props.projectKey;
  if (key === undefined || !event.dataTransfer) {
    event.preventDefault();
    return;
  }
  const targets = targetsOf(row.path);
  // a drop parser refuses more paths, so the drag never starts
  if (targets.length > MAX_FILE_DRAG_PATHS) {
    event.preventDefault();
    const numbers = new Intl.NumberFormat(locale.value);
    dragNotice.value = t('files.drag.tooMany', targets.length, { named: { count: numbers.format(targets.length), max: numbers.format(MAX_FILE_DRAG_PATHS) } });
    announce(dragNotice.value);
    return;
  }
  const files = filesOf(row.path);
  // selected files inside a dragged folder are no targets, so they can pass the limit past which a composer refuses the drop
  const mentions = files.length > 0 && files.length <= MAX_FILE_DRAG_PATHS;
  event.dataTransfer.setData(FILES_ROW_DRAG_MIME, serializeFileDragPayload({ projectKey: key, relativePaths: targets }));
  if (mentions) event.dataTransfer.setData(FILE_DRAG_MIME, serializeFileDragPayload({ projectKey: key, relativePaths: files }));
  event.dataTransfer.effectAllowed = 'copyMove';
  rowDrag = { projectKey: key, relativePaths: targets, sources: new Set(targets), parents: new Set(targets.map(parentOf)) };
  dragLabel.value = dragText(targets, files);
  dragMention.value = mentions;
  if (dragImage.value) event.dataTransfer.setDragImage(dragImage.value, remPx(0.75), remPx(0.75));
}

// The drag image's words after its @: one entry's name, else the count of the files a mention takes, of the folders among the
// targets, or of each.
function dragText(targets: readonly string[], mentioned: readonly string[]): string {
  const fileCount = mentioned.length;
  const fileSet = new Set(mentioned);
  const folderCount = targets.filter((path) => !fileSet.has(path)).length;
  if (fileCount + folderCount === 1) return visibleText(nameOf(targets[0]!));
  const files = t('files.drag.files', fileCount, { named: { count: fileCount } });
  const folders = t('files.drag.folders', folderCount, { named: { count: folderCount } });
  if (folderCount === 0) return files;
  return fileCount === 0 ? folders : t('files.drag.mixed', { files, folders });
}

let revealRun = 0;
/**
 * Reveal in Files: expands every folder above the file, makes its row current and the selection, scrolled into view, and
 * focuses the tree. The project folder has no row, so its reveal leaves none current and none selected. A file of the
 * selected project's other folder (its project folder while the worktree shows, or the reverse) shows that folder first (D31).
 * A later reveal or the user's own choice in the tree ends one still waiting for a listing.
 */
async function reveal(file: FileRef): Promise<void> {
  const run = ++revealRun;
  const asked = choices;
  if (file.projectKey !== props.projectKey && !(await showFolderOf(file))) return;
  if (props.collapsed) emit('expand');
  // the restore of a root just shown, and the scroll of a tree shown again, land before the reveal
  await nextTick();
  await restoring;
  const { relativePath } = file;
  const stopped = (): boolean => run !== revealRun || asked !== choices || !isShown(file);
  if ((relativePath !== '' && !(await expandTo(relativePath, stopped))) || stopped()) return;
  autoRevealRun++;
  chooseSelection(relativePath === '' ? NO_SELECTION : selectOnly(relativePath));
  focusRow(relativePath, 'center');
}

// The shown folder's root key reaches this section in the state main sends before it answers showFolder.
async function showFolderOf(file: FileRef): Promise<boolean> {
  const shown = props.shown;
  const root = parseRootKey(file.projectKey);
  if (!shown?.worktree || root?.projectKey !== shown.projectKey) return false;
  if (root.worktreeId !== undefined && root.worktreeId !== shown.worktree.worktreeId) return false;
  await props.api.showFolder({ projectKey: shown.projectKey, show: root.worktreeId === undefined ? 'project' : 'worktree' });
  await nextTick();
  return file.projectKey === props.projectKey;
}

/** Takes the rename that moved a file from `before` to `now`, itself or a folder above it; false when none did. */
function takeRename(before: string | undefined, now: string | undefined): boolean {
  if (before === undefined) return false;
  const own = [...renames].find(({ from, to }) => (before === from || before.startsWith(`${from}/`)) && now === `${to}${before.slice(from.length)}`);
  return own !== undefined && renames.delete(own);
}

// VS Code's explorer.autoReveal: the active editor's file is expanded to and becomes the tree's current row and its selection,
// scrolled to the middle when out of view, and keyboard focus stays where it is. A collapsed section waits until it opens;
// each newer run and the user's own reveal supersede the one before. The tab of a file the tree opened leaves alone what the
// user chose since, and the active tab a rename of the tree moved is no other file: finishEdit chooses the renamed entry.
let autoRevealRun = 0;
watch(
  [() => editor.activeTab.value?.id, () => editor.activeTab.value?.projectKey, () => editor.activeTab.value?.relativePath, () => props.projectKey, () => props.collapsed],
  async ([tabId, tabProject, path, project, collapsed], [tabBefore, , pathBefore, , collapsedBefore]) => {
    const run = ++autoRevealRun;
    if (tabId === tabBefore && collapsed === collapsedBefore && takeRename(pathBefore, path)) return;
    const tab = editor.activeTab.value;
    const asked = tab ? takeOpens(tab) : undefined;
    const stopped = (): boolean => run !== autoRevealRun || (asked !== undefined && asked !== choices);
    await restoring;
    if (stopped() || collapsed || path === undefined || tabProject !== project || autoRevealExcluded(path)) return;
    if (!(await expandTo(path, stopped)) || stopped()) return;
    focusedPath.value = path;
    selection.value = selectOnly(path);
    revealIndex(indexOf(path), 'center');
  },
  { immediate: true },
);

defineExpose({ reveal, startCreate, collapseAll });
</script>

<template>
  <ToolPane
    tool="files"
    :collapsed="collapsed"
    data-testid="files-section"
    :has-chip="!!shown?.worktree"
  >
    <template #chip>
      <Transition name="t-chip">
        <FilesBranchChip
          v-if="shown?.worktree"
          :api="api"
          :shown="shown"
          :new-chat-shortcut="newChatInWorktreeShortcut"
        />
      </Transition>
    </template>
    <template #actions>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="files-new-file"
        :class="TOOLBAR_BUTTON"
        :disabled="projectKey === undefined"
        :aria-label="t('files.newFile')"
        :title="t('files.newFile')"
        @click="startCreate('newFile')"
      >
        <FilePlus aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="files-new-folder"
        :class="TOOLBAR_BUTTON"
        :disabled="projectKey === undefined"
        :aria-label="t('files.newFolder')"
        :title="t('files.newFolder')"
        @click="startCreate('newFolder')"
      >
        <FolderPlus aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="files-copy-here"
        :class="TOOLBAR_BUTTON"
        :disabled="projectKey === undefined || !!unsupportedText"
        :aria-label="t('files.copyHere')"
        :aria-describedby="unsupportedText ? unsupportedId : undefined"
        :title="unsupportedText || t('files.copyHere')"
        @click="pickCopyIn(fileRef(targetDir()))"
      >
        <FolderInput aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="files-collapse-all"
        :class="TOOLBAR_BUTTON"
        :disabled="expanded.size === 0"
        :aria-label="t('files.collapseAll')"
        :title="t('files.collapseAll')"
        @click="collapseAll"
      >
        <CopyMinus aria-hidden="true" />
      </Button>
    </template>

    <FilesTransferRow
      :api="api"
      :project-key="projectKey"
      @release-focus="takeFocusBack"
    />
    <p
      v-if="projectKey === undefined"
      class="px-3 py-2 text-12 text-(--d-faint)"
    >
      {{ t('files.noProject') }}
    </p>
    <p
      v-else-if="presence !== undefined"
      data-testid="files-absent"
      class="px-3 py-2 text-12 text-(--d-muted)"
    >
      {{ t(`files.absent.${presence}`) }}
    </p>
    <div
      v-else-if="rootListing?.state === 'failed'"
      class="flex items-center gap-2 px-3 py-2 text-12 text-(--d-muted)"
    >
      {{ t('files.loadFailed') }}
      <Button
        size="sm"
        variant="link"
        class="h-auto p-0 text-12"
        @click="load('')"
      >
        {{ t('chats.retry') }}
      </Button>
    </div>
    <p
      v-else-if="rootListing?.state === 'loaded' && rows.length === 0"
      class="px-3 py-2 text-12 text-(--d-faint)"
    >
      {{ t('files.empty', { project: projectName }) }}
    </p>

    <!-- The drop target: OS files and Files rows land in the folder under the pointer, or the project folder over empty space. -->
    <div class="relative flex min-h-0 flex-1 flex-col">
      <!-- A virtualized tree (flattened visible rows) with aria-activedescendant; no shadcn part virtualizes a tree. -->
      <div
        v-bind="containerProps"
        :id="treeId"
        role="tree"
        :tabindex="rows.length > 0 ? 0 : -1"
        aria-multiselectable="true"
        data-testid="files-tree"
        :aria-label="t('files.treeLabel', { project: projectName })"
        :aria-describedby="helpId"
        :aria-activedescendant="activeDescendant"
        :data-away="away || undefined"
        :data-drop-target="dropTarget ?? undefined"
        class="group/tree d-dim-transition min-h-0 flex-1 overflow-x-hidden pb-2"
        :class="[{ 'opacity-(--d-opacity-disabled)': away, 'overflow-y-hidden! [scrollbar-gutter:stable]': autoScroll.holding.value }, treeRing]"
        @focus="onTreeFocus"
        @blur="dragNotice = ''"
        @mousedown="onPress"
        @keydown="onKeydown"
        @keyup="onKeyup"
        @contextmenu="onTreeContextMenu"
        @dragenter="onTreeDragOver"
        @dragover="onTreeDragOver"
        @dragleave="onTreeDragLeave"
        @drop="onTreeDrop"
        @cut="onClipboardSet($event, 'cut')"
        @copy="onClipboardSet($event, 'copy')"
        @paste="onPaste"
        @scrollend="saveState"
      >
        <div v-bind="wrapperProps">
          <template
            v-for="{ data: row, index } in visibleRows"
            :key="rowKey(row)"
          >
            <div
              v-if="row.kind === 'input'"
              role="none"
              class="flex items-center gap-1.25 pr-2.5"
              :style="{ height: `${remPx(ROW_REM)}px`, paddingLeft: `${INDENT_START_REM + row.depth * INDENT_REM}rem` }"
            >
              <span class="w-3.5 shrink-0" />
              <FileIcon
                :path="inputIcon(row).path"
                :directory="row.directory"
                :open="inputIcon(row).open"
                class="size-3.5 shrink-0"
              />
              <div class="relative min-w-0 flex-1">
                <Input
                  v-model="editName"
                  data-testid="files-edit-input"
                  :maxlength="MAX_FILE_NAME_LENGTH"
                  :aria-label="t(`files.inputLabel.${row.edit.mode}`)"
                  :aria-invalid="editMessage !== null"
                  :aria-describedby="editMessage ? `${treeId}-edit-message` : undefined"
                  class="h-5.5 rounded-5 border-(--d-accent-fill) bg-(--d-input) px-1.5 py-0 text-12.5 focus-visible:ring-0 focus-visible:ring-offset-0"
                  :class="editMessage ? 'border-(--d-danger-fill)' : ''"
                  @input="editTouched = true"
                  @keydown="onEditKeydown"
                  @blur="onEditBlur"
                />
                <p
                  v-if="editMessage"
                  :id="`${treeId}-edit-message`"
                  role="alert"
                  data-testid="files-edit-message"
                  class="absolute inset-x-0 top-full z-10 mt-0.5 rounded-5 border border-(--d-danger-fill) bg-(--d-card) px-1.5 py-0.5 text-11 text-(--d-danger-text) shadow-(--d-shadow)"
                >
                  {{ editMessage }}
                </p>
              </div>
            </div>
            <div
              v-else
              :id="rowId(index)"
              role="treeitem"
              :data-tree-path="row.path"
              data-testid="files-row"
              :aria-level="row.depth + 1"
              :aria-posinset="row.position"
              :aria-setsize="row.setSize"
              :aria-expanded="row.directory ? row.expanded : undefined"
              :aria-selected="isSelected(row.path)"
              :aria-busy="row.loading || undefined"
              :title="rowTitle(row)"
              draggable="true"
              :data-cut="isCut(row.path) || undefined"
              class="files-row relative flex cursor-pointer items-center gap-1.25 pr-2.5 select-none"
              :class="[dropTarget === row.path ? 'bg-(--d-accent-soft)' : isSelected(row.path) ? 'bg-[color-mix(in_srgb,var(--d-muted)_16%,transparent)] group-focus-within/tree:bg-(--d-accent-soft)' : 'hover:bg-(--d-hover)', index === focusedIndex ? ROW_RING : '']"
              :style="{ height: `${remPx(ROW_REM)}px`, paddingLeft: `${INDENT_START_REM + row.depth * INDENT_REM}rem` }"
              @click="onRowClick($event, row)"
              @contextmenu="onContextMenu($event, row)"
              @dragstart="onDragStart($event, row)"
              @dragend="onRowDragEnd"
            >
              <!-- The drop highlight: the row's focus outline; the accent tint is the row's own background, under its icon and name. -->
              <span
                v-if="dropTarget === row.path"
                aria-hidden="true"
                data-testid="files-drop-highlight"
                class="d-fade-in pointer-events-none absolute inset-0 shadow-[inset_0_0_0_1px_var(--d-accent-fill)]"
              />
              <span class="flex w-3.5 shrink-0 text-(--d-faint)">
                <ChevronRight
                  v-if="row.directory"
                  aria-hidden="true"
                  class="size-3 transition-transform duration-150 ease-out"
                  :class="row.expanded ? 'rotate-90' : ''"
                />
              </span>
              <FileIcon
                :path="row.path"
                :directory="row.directory"
                :open="row.expanded"
                :link="row.link ? (row.link.broken ? 'broken' : true) : false"
                class="size-3.5 shrink-0"
              />
              <span
                data-testid="files-name"
                class="min-w-0 flex-1 truncate"
                :data-ignored="decoration(row).ignored || undefined"
                :class="decoration(row).ignored ? (isSelected(row.path) ? 'text-(--d-faint-text)' : 'text-(--d-faint)') : ''"
                :style="decoration(row).letter && !row.directory && decoration(row).own ? { color: TONE_TEXT[decoration(row).own!.tone] } : undefined"
              >{{ visibleText(row.name) }}</span>
              <StatusLetter
                v-if="decoration(row).letter"
                data-testid="files-decoration"
                aria-hidden="true"
                :letter="decoration(row).letter!"
                :tone="decoration(row).own!.tone"
                :title="decoration(row).title"
              />
              <span
                v-else-if="decoration(row).dot"
                data-testid="files-folder-dot"
                :data-tone="decoration(row).dot"
                class="mx-1.25 size-1.5 shrink-0 rounded-full"
                :style="{ backgroundColor: TONE_TEXT[decoration(row).dot!] }"
              />
              <span
                v-if="decoration(row).title"
                class="sr-only"
              >{{ decoration(row).title }}</span>
              <span
                v-if="row.link"
                data-testid="files-link"
                class="sr-only"
              >{{ linkText(row.link) }}</span>
            </div>
          </template>
        </div>
      </div>
      <span
        v-if="dropTarget === ''"
        aria-hidden="true"
        data-testid="files-drop-root"
        class="d-fade-in pointer-events-none absolute inset-0 bg-(--d-accent-soft) shadow-[inset_0_0_0_1px_var(--d-accent-fill)]"
      />
      <!-- Says where the drop lands and whether it copies or moves; the drag is a pointer gesture, so it stays out of the tree. -->
      <Transition name="t-pop">
        <div
          v-if="dropHint"
          aria-hidden="true"
          data-testid="files-drop-hint"
          :data-action="hintRefused ? 'refused' : dropCopies ? 'copy' : 'move'"
          class="pointer-events-none absolute inset-x-1.5 bottom-1.5 flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-11 font-semibold shadow-(--d-shadow)"
          :class="hintRefused ? 'border border-(--d-border2) bg-(--d-card) text-(--d-text)' : 'bg-(--d-accent-fill) text-(--d-on-accent)'"
        >
          <component
            :is="hintRefused ? Ban : dropCopies ? Copy : FolderInput"
            class="size-3.25 shrink-0"
            :class="hintRefused ? 'text-(--d-danger-text)' : ''"
          />
          <span
            class="min-w-0"
            :class="hintRefused ? 'text-pretty' : 'truncate'"
          >{{ dropHint }}</span>
        </div>
      </Transition>
    </div>
    <p
      :id="helpId"
      class="sr-only"
    >
      {{ keyboardHelp }}
      <span
        v-if="unsupportedText"
        :id="unsupportedId"
        data-testid="files-transfers-unsupported"
      >{{ unsupportedText }}</span>
    </p>
    <p
      role="status"
      aria-live="polite"
      data-testid="files-live"
      class="sr-only"
    >
      {{ announcement }}
    </p>
    <!-- The drag image: a chip naming what is dragged, drawn off screen for setDragImage. In body, since the section body is a scope
         root whose paint containment would make this fixed box relative to it and clip it. -->
    <Teleport to="body">
      <div
        ref="dragImage"
        data-testid="files-drag-image"
        aria-hidden="true"
        class="files-drag-image pointer-events-none fixed -top-40 left-0 flex items-center gap-1.5 rounded-7 border border-(--d-accent-fill) bg-(--d-card) px-2 py-1 text-12 text-(--d-text) shadow-(--d-shadow)"
      >
        <span
          v-if="dragMention"
          class="font-semibold text-(--d-accent-text)"
        >@</span>{{ dragLabel }}
      </div>
    </Teleport>
  </ToolPane>
</template>
