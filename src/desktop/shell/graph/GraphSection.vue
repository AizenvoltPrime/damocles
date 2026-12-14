<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, toRaw, triggerRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useDevicePixelRatio, useResizeObserver, useVirtualList } from '@vueuse/core';
import { ArrowDownToLine, ArrowUpFromLine, CloudDownload, CloudUpload, Crosshair, FolderX, GitBranch, GitCommitHorizontal, RefreshCw, ShieldAlert, TriangleAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { remPx } from '@/composables/useRemPx';
import { ARRIVAL_MS } from '@/composables/useLiveArrivals';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { visibleText } from '@shared/visible-text';
import type { CommitFlyoutAnchor, CommitFlyoutClosed, CommitFlyoutView, OverlayRect, OverlayRefPickerRef } from '../../preload/overlay-channels';
import { MAX_REF_PICKER_REFS } from '../../preload/overlay-channels';
import type { ScmArtifactsResult, ScmCommitDetailsResult, ScmHistoryCommit, ScmHistoryLoad, ScmHistoryRef, ScmHistoryResult, ScmRunRequest } from '../../preload/scm-channels';
import type { DamoclesShellApi, GraphRefChoice, ShellPlatform, ShellViewState } from '../../preload/shell-channels';
import ToolPane from '../components/ToolPane.vue';
import { CHIP_LABEL_FOLD, TOOLBAR_BUTTON } from '../components/sidebar-section';
import { TOOLS_DOCK } from '../components/tools-dock';
import ScmStateCard from '../scm/ScmStateCard.vue';
import { scmStateCard, type ScmStateCard as StateCard } from '../scm/scm-state';
import { SCM_STORE } from '../scm/scm-store';
import { fromNow } from '../scm/scm-list';
import { actionOf, graphCommitCall, graphCommitMenu, graphRefCall, graphRefMenu, isGraphCommitAction, isGraphRefAction, toOverlayMenu, type ScmMenuNode, type ScmRowCall } from '../scm/scm-menus';
import GraphRow from './GraphRow.vue';
import {
  chipText,
  composeListRows,
  headInChoice,
  keptChoice,
  laneListRows,
  lanePath,
  pickerRefs,
  refChangeAction,
  ROW_REM,
  sameChoice,
  shortFromNow,
  type DetailsState,
  type GraphListRow,
} from './graph-model';
import type { CommitStatusView } from '@shared/forge/ci';
import type { ContainingChange, HistoryForgeContext } from '@shared/forge/history';
import { createAvatarAsks } from '../forge/history-view';
import { laneMetrics } from './lanes';

// The Graph section (plan slice 13, A.4; VS Code's SCM Graph view, scmHistoryViewPane.ts): the history of the repository Source
// control shows (D58, D31), with the ref picker, paging, Go to Current, the Outdated rule and the commit and ref menus. Every
// action calls the damocles:scm:* operation Source control's menus call for it.
const props = defineProps<{
  api: DamoclesShellApi;
  // the shown folder's root key (D31)
  projectKey: string | undefined;
  platform: ShellPlatform;
  // ShellViewState.graph: the saved ref choices of the selected project's repository roots (AD8)
  saved: ShellViewState['graph'];
  collapsed: boolean;
  // false while the sidebar is hidden (it slides out with the pane still drawn): the details card closes
  sidebarShown: boolean;
}>();
const { t, locale } = useI18n();
const store = inject(SCM_STORE)!;
const toolsDock = inject(TOOLS_DOCK, null);

// ms between refreshes of the rows' relative times
const AGE_TICK_MS = 60_000;
// rows from the end of the loaded list at which the next page is read (VS Code's pageOnScroll)
const PAGE_AHEAD_ROWS = 10;
// skeleton rows while the first page loads
const SKELETON_ROWS = 6;

const section = ref<InstanceType<typeof ToolPane> | null>(null);
const treeId = useId();
const helpId = useId();

const view = computed(() => (props.projectKey === undefined ? undefined : store.views.value.get(props.projectKey)));
const untrusted = computed(() => view.value?.state === 'untrusted');
// D58: the repository Source control's picker and the Repositories section select; a closed one is in no view.
const repo = computed(() => {
  const current = view.value;
  if (current?.state !== 'ready' || current.selectedRepoId === null) return undefined;
  return current.repos.find((entry) => entry.repoId === current.selectedRepoId);
});
const repoId = computed(() => repo.value?.repoId);
const snapshot = computed(() => (repoId.value === undefined ? undefined : store.snapshots.value.get(repoId.value)));
// The ref choice per repository root the section shows and saves, with the revision main gave it (0 for a root not listed).
// Main's apply when the shown folder changes, and per root when main changed it (a new revision), never on another state
// push, which may not carry the section's newest save yet.
const choices = shallowRef(new Map<string, { readonly revision: number; readonly choice: GraphRefChoice | null }>());
watch(() => props.projectKey, () => {
  choices.value = new Map(props.saved.map((entry) => [entry.key, entry]));
}, { immediate: true });
watch(() => props.saved, (entries) => {
  const changed = entries.filter((entry) => choices.value.get(entry.key)?.revision !== entry.revision);
  if (changed.length > 0) choices.value = new Map([...choices.value, ...changed.map((entry) => [entry.key, entry] as const)]);
});
function saveChoice(root: string, next: GraphRefChoice): void {
  const revision = choices.value.get(root)?.revision ?? 0;
  choices.value = new Map(choices.value).set(root, { revision, choice: next });
  props.api.saveViewState({ kind: 'graph', key: root, revision, choice: typeof next === 'string' ? next : [...next] });
}
const choice = computed<GraphRefChoice>(() => (repo.value ? choices.value.get(repo.value.root)?.choice ?? 'auto' : 'auto'));
const choiceKey = computed(() => JSON.stringify(choice.value));

type Status = 'idle' | 'loading' | 'ready' | 'empty' | 'failed' | 'untrusted';
const status = ref<Status>('idle');
const commits = shallowRef<readonly ScmHistoryCommit[]>([]);
const load = shallowRef<ScmHistoryLoad | undefined>(undefined);
const cursor = ref<string | undefined>(undefined);
const loading = ref(false);
const loadingMore = ref(false);
// the last page read failed: the list ends in a row to try again, and scrolling reads no page until it is used
const moreFailed = ref(false);
const outdated = ref(false);
// the commit whose details card is open; each card shows a commit's details, read once
const flyout = ref<string | null>(null);
const DETAILS_LOADING: DetailsState = { state: 'loading' };
const details = shallowRef(new Map<string, DetailsState>());
// each shown commit's CI status, read once per opening; null: no account for the server, so no CI line
const statuses = shallowRef(new Map<string, CommitStatusView | null>());
// each shown commit's merged MR/PR, asked on each opening until one is known; one ask per commit at a time
const merged = shallowRef(new Map<string, ContainingChange | null>());
let mergedAsking = new Set<string>();
// history details: the repository's server (null: none registered, so no links, avatars, CI or MR) and the authors' avatar keys by
// lower-cased email, asked per email for the repository and context as createAvatarAsks rules
const forgeContext = shallowRef<HistoryForgeContext | null>(null);
const avatars = shallowRef(new Map<string, string>());
let avatarAsks = createAvatarAsks();
let contextRead = 0;
// the hovered commit (its lane lights) and the row holding the roving tabindex
const hovered = ref<string | null>(null);
const focusedKey = ref<string | null>(null);
// a load asked while one runs is run once that one ends
let again = false;
let generation = 0;
// what the list showed before, for live arrivals: hashes already seen for this repository and choice
let seen = new Set<string>();
let seenFor = '';
let headRevision: { repoId: string; revision: string } | undefined;
// the repository and choice (as choiceKey writes it) the rows show once a load landed; a choice that becomes it loads nothing
let shownFor: string | undefined;
// the list must load when the section opens again
let stale = false;

const run = (request: ScmRunRequest): Promise<unknown> => store.api.run(request);
async function call(entry: ScmRowCall): Promise<void> {
  await ('run' in entry ? run(entry.run) : store.api.copy(entry.copy));
}

// Lanes on whole device pixels at the current font and scale (plan slice 13's 26px rows).
const { pixelRatio } = useDevicePixelRatio();
const rowHeight = computed(() => Math.round(remPx(ROW_REM)));
const lane = computed(() => laneMetrics(remPx(1), pixelRatio.value));
const skeletonRadius = computed(() => (lane.value.width * 4) / 11);

/** A skeleton row's lane, stopped at its hollow node's outer edge so the node shows the row behind it. */
function skeletonLane(index: number): string {
  const { width, stroke } = lane.value;
  const middle = rowHeight.value / 2;
  const edge = skeletonRadius.value + stroke / 2;
  const above = index > 1 ? `M ${width} 0 V ${middle - edge}` : '';
  const below = index < SKELETON_ROWS ? `M ${width} ${middle + edge} V ${rowHeight.value}` : '';
  return `${above} ${below}`.trim();
}

const tree = ref<HTMLElement | null>(null);

// The px a subject takes on one line at the row's 12px text, measured with the tree's font, so its minimum share is no wider.
let measurer: CanvasRenderingContext2D | null | undefined;
// the canvas font, read from the tree's style once per root font size rather than once per subject
let measurerFont: string | undefined;
const subjectWidths = new Map<string, number>();
function subjectWidth(text: string): number {
  let width = subjectWidths.get(text);
  if (width !== undefined) return width;
  measurer ??= document.createElement('canvas').getContext('2d');
  if (!measurer) return 0;
  if (measurerFont === undefined) {
    const font = `${remPx(0.75)}px ${getComputedStyle(tree.value ?? document.body).fontFamily}`;
    measurer.font = font;
    // kept only once read from the tree itself, which mounts after the first rows render
    if (tree.value) measurerFont = font;
  }
  width = Math.ceil(measurer.measureText(visibleText(text)).width);
  subjectWidths.set(text, width);
  return width;
}
// the root font changes every width
watch(() => remPx(1), () => {
  subjectWidths.clear();
  measurerFont = undefined;
});

// The lanes and their geometry depend on the commits and the lane metrics alone, so a page read starting composes rows on
// top of them without running the port again.
const laneRows = computed(() => laneListRows(commits.value, load.value, { rowHeight: rowHeight.value, laneWidth: lane.value.width }));
const rows = computed<GraphListRow[]>(() => composeListRows(laneRows.value, loadingMore.value ? 'loading' : moreFailed.value ? 'failed' : undefined));
// aria-setsize of the commit rows: their count once the history ended, else unknown (-1) while pages remain
const laneCount = computed(() => (cursor.value === undefined ? laneRows.value.length : -1));
const { list: visibleRows, containerProps, wrapperProps } = useVirtualList(rows, { itemHeight: () => rowHeight.value, overscan: 10 });
watch(() => containerProps.ref.value, (element) => {
  tree.value = element;
}, { immediate: true });

const now = ref(Date.now());
const ageTimer = setInterval(() => {
  now.value = Date.now();
}, AGE_TICK_MS);
const timeOf = (date: number): string => fromNow(date, now.value, locale.value);
const shortTimeOf = (date: number): string => shortFromNow(date, now.value, locale.value);

// Live arrivals (useLiveArrivals.ts's rule): commits new to a reload of the same repository and choice enter once; a first load,
// a page read on scroll and a row a scroll mounts never do.
const arrivals = reactive(new Map<string, number>());
const arrivalTimers = new Set<ReturnType<typeof setTimeout>>();
function markArrivals(hashes: readonly string[]): void {
  hashes.forEach((hash, index) => arrivals.set(hash, index));
  const timer = setTimeout(() => {
    arrivalTimers.delete(timer);
    for (const hash of hashes) arrivals.delete(hash);
  }, ARRIVAL_MS);
  arrivalTimers.add(timer);
}

// HEAD moved to another commit since the last load of the repository: its node's halo pulses once. Go to Current landed on a
// commit: its row flashes once. Each mark outlives its animation by a little and no more, so a row a later scroll mounts never
// replays it.
const ONE_SHOT_MS = 1000;
const halo = ref<string | null>(null);
const flash = ref<string | null>(null);
let haloTimer: ReturnType<typeof setTimeout> | undefined;
let flashTimer: ReturnType<typeof setTimeout> | undefined;
function pulseHalo(hash: string): void {
  halo.value = hash;
  clearTimeout(haloTimer);
  haloTimer = setTimeout(() => {
    halo.value = null;
  }, ONE_SHOT_MS);
}
function flashRow(key: string): void {
  flash.value = key;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flash.value = null;
  }, ONE_SHOT_MS);
}

function reset(): void {
  generation++;
  commits.value = [];
  load.value = undefined;
  cursor.value = undefined;
  loading.value = false;
  loadingMore.value = false;
  moreFailed.value = false;
  outdated.value = false;
  closeFlyout();
  details.value = new Map();
  statuses.value = new Map();
  merged.value = new Map();
  mergedAsking = new Set();
  again = false;
  shownFor = undefined;
  halo.value = null;
  flash.value = null;
  focusedKey.value = null;
  hovered.value = null;
  status.value = 'idle';
}

/** Reads the first page for the repository and its choice, dropping what is loaded; one asked meanwhile runs after it. */
async function reload(): Promise<void> {
  const id = repoId.value;
  const root = repo.value?.root;
  if (id === undefined || root === undefined || untrusted.value) return;
  if (props.collapsed) {
    stale = true;
    return;
  }
  if (loading.value) {
    again = true;
    return;
  }
  stale = false;
  const asked = choice.value;
  // a page read under way belongs to the load this one replaces: its answer is dropped, so its row goes now
  const read = ++generation;
  loadingMore.value = false;
  moreFailed.value = false;
  loading.value = true;
  if (commits.value.length === 0) status.value = 'loading';
  // A refused invoke shows the failure note too, rather than a list that never stops loading.
  const result = await store.api.history({ repoId: id, refs: typeof asked === 'string' ? asked : [...asked] }).catch((): ScmHistoryResult => ({ ok: false, reason: 'failed' }));
  if (read !== generation) return;
  loading.value = false;
  // the choice changed while this load ran: its answer, and the pruned choice it would keep, belong to the old one
  if (!sameChoice(asked, choice.value)) {
    again = false;
    await reload();
    return;
  }
  if (!result.ok || !result.page.load) {
    commits.value = [];
    load.value = undefined;
    cursor.value = undefined;
    shownFor = undefined;
    status.value = result.ok ? 'failed' : result.reason === 'untrusted' ? 'untrusted' : result.reason === 'empty' ? 'empty' : result.reason === 'noRepository' ? 'idle' : 'failed';
  } else {
    const page = result.page;
    const next = page.load!;
    const key = `${id}\0${JSON.stringify(asked)}`;
    if (seenFor === key && status.value === 'ready') markArrivals(page.commits.filter((commit) => !seen.has(commit.hash)).map((commit) => commit.hash));
    else seen = new Set();
    seenFor = key;
    for (const commit of page.commits) seen.add(commit.hash);
    const revision = next.headRefs.head.revision;
    if (headRevision?.repoId === id && headRevision.revision !== revision) pulseHalo(revision);
    headRevision = { repoId: id, revision };
    commits.value = page.commits;
    load.value = next;
    cursor.value = page.cursor;
    status.value = 'ready';
    askAvatars(page.commits);
    outdated.value = false;
    if (flyout.value !== null && !page.commits.some((commit) => commit.hash === flyout.value)) closeFlyout();
    // VS Code's refresh shows the top again.
    containerProps.ref.value?.scrollTo({ top: 0 });
    const kept = keptChoice(asked, next.resolvedRefs);
    shownFor = `${id}\0${JSON.stringify(kept)}`;
    if (!sameChoice(kept, asked)) saveChoice(root, kept);
  }
  if (again) {
    again = false;
    await reload();
  }
}

/** Reads the next page of the current load, which reads the snapshot the first page resolved. */
async function loadMore(): Promise<boolean> {
  const id = repoId.value;
  const from = cursor.value;
  if (id === undefined || from === undefined || loading.value || loadingMore.value) return false;
  const read = generation;
  moreFailed.value = false;
  loadingMore.value = true;
  const asked = choice.value;
  const result = await store.api.history({ repoId: id, refs: typeof asked === 'string' ? asked : [...asked], cursor: from }).catch((): ScmHistoryResult => ({ ok: false, reason: 'failed' }));
  if (read !== generation) return false;
  loadingMore.value = false;
  // the cursor stays, so the row's Try again reads this page again
  if (!result.ok) {
    moreFailed.value = true;
    return false;
  }
  const known = new Set(commits.value.map((commit) => commit.hash));
  const added = result.page.commits.filter((commit) => !known.has(commit.hash));
  for (const commit of added) seen.add(commit.hash);
  commits.value = [...commits.value, ...added];
  cursor.value = result.page.cursor;
  askAvatars(added);
  return true;
}

// author avatars: one call per page that rendered (at most MAX_HISTORY_AUTHORS authors each), never awaited by the load; with
// showAvatars off or no registered server nothing is asked.
function askAvatars(page: readonly ScmHistoryCommit[]): void {
  const id = repoId.value;
  const context = forgeContext.value;
  if (id === undefined || context === null || !context.showAvatars) return;
  const read = contextRead;
  const asks = avatarAsks;
  for (const authors of asks.batches(page.map((commit) => ({ sha: commit.hash, email: commit.email, name: commit.author })))) {
    props.api.forge.authorAvatars(id, authors).then((answer) => {
      asks.settle(authors, answer);
      if (read !== contextRead) return;
      const next = new Map(avatars.value);
      for (const [email, key] of Object.entries(answer)) next.set(email, key);
      avatars.value = next;
    }, (error: unknown) => {
      asks.settle(authors, undefined);
      console.error('[forge] main refused the author avatars', error);
    });
  }
}

// A picture that would not load drops its key, so the initial shows, and is asked for once more.
let avatarRetry = false;
function avatarFailed(commit: ScmHistoryCommit): void {
  const email = commit.email.trim().toLowerCase();
  if (!avatars.value.has(email)) return;
  const next = new Map(avatars.value);
  next.delete(email);
  avatars.value = next;
  if (!avatarAsks.pictureFailed(email) || avatarRetry) return;
  // every row of a key that went fails together; one call asks for them all
  avatarRetry = true;
  queueMicrotask(() => {
    avatarRetry = false;
    askAvatars(commits.value);
  });
}

// The repository's server, read when the repository changes and again on every forge change (an account, a server or
// showAvatars); what was asked under the old context is asked again under the new one, and what the context no longer
// covers goes.
async function readContext(): Promise<void> {
  const id = repoId.value;
  const read = ++contextRead;
  avatarAsks = createAvatarAsks();
  if (id === undefined) {
    forgeContext.value = null;
    avatars.value = new Map();
    return;
  }
  let context: HistoryForgeContext | null;
  try {
    context = await props.api.forge.historyContext(id);
  } catch (error) {
    console.error('[forge] main refused the history context', error);
    context = null;
  }
  if (read !== contextRead) return;
  forgeContext.value = context;
  if (context === null || !context.showAvatars) avatars.value = new Map();
  if (context === null) {
    // no server any more: a "Merged in" or pipeline link would only fail
    merged.value = new Map();
    statuses.value = new Map();
    return;
  }
  askAvatars(commits.value);
  const shown = flyout.value;
  if (shown !== null) {
    if (!statuses.value.has(shown)) void readStatus(shown, false);
    void readMerged(shown);
  }
}

watch(repoId, () => {
  forgeContext.value = null;
  avatars.value = new Map();
  void readContext();
}, { immediate: true });
const stopForge = props.api.forge.onChanged(() => void readContext());

const avatarOf = (commit: ScmHistoryCommit): { showAvatar: boolean; avatarKey: string | undefined } => ({
  showAvatar: forgeContext.value?.showAvatars === true,
  avatarKey: avatars.value.get(commit.email.trim().toLowerCase()),
});

watch([repoId, choiceKey, untrusted], ([id, key, isUntrusted], [previousId, , wasUntrusted]) => {
  if (id !== previousId) {
    reset();
    seen = new Set();
    seenFor = '';
  } else if (wasUntrusted !== undefined && isUntrusted !== wasUntrusted) {
    // a trusted folder with no repository keeps its undefined id, and reload reads nothing for it; the first run has no trust before it
    reset();
  }
  if (untrusted.value) {
    reset();
    status.value = 'untrusted';
    return;
  }
  // the choice a load pruned and emitted itself: the rows already show it
  if (!loading.value && shownFor === `${id}\0${key}`) return;
  void reload();
}, { immediate: true });

function retryMore(): void {
  if (moreFailed.value) void loadMore();
}

// Leaving the Graph (another tab, a folded dock) closes its details card.
watch(() => props.collapsed, (collapsed) => {
  if (collapsed) closeFlyout();
  else if (stale) void reload();
});
watch(() => props.sidebarShown, (shown) => {
  if (!shown) closeFlyout();
});

// HEAD's ref changed (a checkout): the Graph reloads, as VS Code's historyItemRef id change does. A change of repository
// changes the snapshot's HEAD too, and its own watcher above loads it.
const headKey = computed(() => {
  const head = snapshot.value?.head;
  if (!head) return undefined;
  return head.type === 'detached' ? `detached:${head.commit}` : `${head.type}:${head.name}`;
});
watch([repoId, headKey], ([id, next], [previousId, previous]) => {
  if (id === previousId && next !== undefined && previous !== undefined && next !== previous) void reload();
});

const atTop = (): boolean => (containerProps.ref.value?.scrollTop ?? 0) <= 0;

// A ref change: one the engine made reloads; one made in the background reloads at the top, else marks the graph Outdated.
const stopArtifacts = store.onArtifactsChanged((changed) => {
  if (changed.repoId !== repoId.value || changed.refs === undefined) return;
  if (props.collapsed) {
    stale = true;
    return;
  }
  if (refChangeAction(changed.refs === 'background', atTop()) === 'reload') void reload();
  else outdated.value = true;
});

function onScroll(): void {
  const container = containerProps.ref.value;
  if (!container) return;
  scheduleFlyoutUpdate();
  if (outdated.value && container.scrollTop <= 0) {
    void reload();
    return;
  }
  const end = visibleRows.value.at(-1)?.index ?? 0;
  if (cursor.value !== undefined && !moreFailed.value && end >= rows.value.length - PAGE_AHEAD_ROWS) void loadMore();
}
// A first page shorter than the list's height leaves nothing to scroll: the next page loads as the rows end in view.
watch(visibleRows, () => {
  const end = visibleRows.value.at(-1)?.index ?? 0;
  if (status.value === 'ready' && cursor.value !== undefined && !moreFailed.value && end >= rows.value.length - PAGE_AHEAD_ROWS) void loadMore();
});

// The header chip (A.4) and the title actions.
const chip = computed(() => chipText(choice.value, { auto: t('graph.auto'), all: t('graph.all'), refs: (n) => t('graph.refsCount', n, { named: { n } }) }));
// Auto, All and "N refs" never truncate; one ref's name may run long, so it truncates.
const chipNamesRef = computed(() => choice.value !== 'auto' && choice.value !== 'all' && choice.value.length === 1);
const ready = computed(() => status.value === 'ready');
const canGoToCurrent = computed(() => ready.value && load.value !== undefined && headInChoice(choice.value, load.value));
const hasRemotes = computed(() => (snapshot.value?.remotes.length ?? 0) > 0);
const onBranch = computed(() => snapshot.value?.head?.type === 'branch' && snapshot.value.commit !== null);
const upstream = computed(() => snapshot.value?.upstream ?? null);
const upstreamName = computed(() => load.value?.headRefs.upstream?.name ?? (upstream.value ? `${upstream.value.remote}/${upstream.value.branch}` : ''));

// The refresh icon spins while a load runs and then coasts to its next full turn rather than snapping upright.
const spinner = ref<HTMLElement | null>(null);
const settle = ref<{ from: number; time: number } | null>(null);
watch(loading, (on, was) => {
  const element = spinner.value;
  if (on || !was || !element) {
    settle.value = null;
    return;
  }
  // Read before the patch drops .d-spinning; reduced motion and a spin never painted leave no angle to settle from.
  const matrix = /^matrix\(([^,]+),\s*([^,]+)/.exec(getComputedStyle(element).transform);
  if (!matrix) return;
  const angle = (Math.atan2(Number(matrix[2]), Number(matrix[1])) * 180 / Math.PI + 360) % 360;
  if (angle === 0) return;
  settle.value = { from: angle, time: Math.round(Math.max(0.3, ((360 - angle) / 360) * 1.2) * 100) / 100 };
});

// A chip text on its way out is presentation only: it leaves without its test id and hidden from assistive technology.
function retire(element: Element): void {
  element.removeAttribute('data-testid');
  element.setAttribute('aria-hidden', 'true');
}

function refresh(): void {
  outdated.value = false;
  void reload();
}

async function goToCurrent(): Promise<void> {
  if (!canGoToCurrent.value) return;
  for (;;) {
    const index = rows.value.findIndex((row) => row.kind === 'commit' && row.row.kind === 'HEAD');
    if (index >= 0) {
      const row = rows.value[index]!;
      const container = containerProps.ref.value;
      if (container) {
        const top = index * rowHeight.value;
        // The CSS reduced-motion rule does not reach a script's smooth scroll.
        container.scrollTo({ top: Math.max(0, top - (container.clientHeight - rowHeight.value) / 2), behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      }
      focusedKey.value = row.key;
      flashRow(row.key);
      return;
    }
    if (cursor.value === undefined || !(await loadMore())) return;
  }
}

// The ref picker (A.4), in the overlay: the repository's branches, remote branches and tags, read through the artifacts list.
const pickerOpen = ref(false);
async function openPicker(event: MouseEvent): Promise<void> {
  const id = repoId.value;
  const root = repo.value?.root;
  if (id === undefined || root === undefined || pickerOpen.value) return;
  const anchor = (event.currentTarget as HTMLElement).getBoundingClientRect();
  pickerOpen.value = true;
  const ask = async (): Promise<void> => {
    const groups = await Promise.all((['branches', 'remoteBranches', 'tags'] as const).map((group) =>
      store.api.artifacts({ repoId: id, group }).catch((): ScmArtifactsResult => ({ ok: false, reason: 'failed' }))));
    const listed = groups.flatMap((result): OverlayRefPickerRef[] => {
      if (!result.ok) return [];
      const { artifacts } = result;
      return artifacts.group === 'branches' || artifacts.group === 'remoteBranches' || artifacts.group === 'tags' ? artifacts.rows.map((row) => ({ id: row.ref, name: row.name })) : [];
    });
    const current = choice.value;
    const { refs, omitted } = pickerRefs(listed, current, MAX_REF_PICKER_REFS);
    const offered = new Set(refs.map((ref) => ref.id));
    const selected: GraphRefChoice = typeof current === 'string' ? current : current.filter((ref) => offered.has(ref));
    const answer = await props.api.requestOverlay({
      kind: 'refPicker',
      anchor: { x: Math.max(0, anchor.left), y: Math.max(0, anchor.top), width: anchor.width, height: anchor.height },
      refs,
      selected: typeof selected === 'string' ? selected : selected.length === 0 ? 'auto' : [...selected],
      failed: groups.some((result) => !result.ok),
      omitted,
    });
    if (answer.kind === 'refPicker' && !sameChoice(answer.choice, choice.value)) saveChoice(root, answer.choice);
  };
  try {
    await (section.value ? section.value.holdActions(ask()) : ask());
  } finally {
    pickerOpen.value = false;
  }
}

// A commit's details for its card, read once per repository: they never change for a hash, so a reload keeps the answer.
async function readDetails(hash: string): Promise<void> {
  const id = repoId.value;
  if (id === undefined) return;
  details.value.set(hash, DETAILS_LOADING);
  triggerRef(details);
  const result = await store.api.commitDetails({ repoId: id, hash }).catch((): ScmCommitDetailsResult => ({ ok: false, reason: 'failed' }));
  if (repoId.value !== id) return;
  details.value.set(hash, result.ok ? { state: 'ready', details: result.details } : { state: 'failed' });
  triggerRef(details);
}

// the card's CI line: only on a registered server, so no account means no line flashing in and out; readContext reads it once one shows.
async function readStatus(hash: string, retry: boolean): Promise<void> {
  const id = repoId.value;
  if (id === undefined || forgeContext.value === null) return;
  const read = generation;
  const loading: CommitStatusView = { status: 'loading' };
  statuses.value.set(hash, loading);
  triggerRef(statuses);
  let status: CommitStatusView | null;
  try {
    status = await props.api.forge.commitStatus(id, hash, retry);
  } catch (error) {
    console.error('[ci] main refused the commit status', error);
    status = { status: 'error', message: t('graph.status.readFailed') };
  }
  if (read !== generation || forgeContext.value === null) {
    // a CI status can change, so a reload drops the answer; the next opening, or the card still open on it, reads it again
    if (statuses.value.get(hash) !== loading) return;
    statuses.value.delete(hash);
    triggerRef(statuses);
    if (flyout.value === hash) void readStatus(hash, false);
    return;
  }
  statuses.value.set(hash, status);
  triggerRef(statuses);
}

// "Merged in !45": only on a registered server; core answers null for none, no account or a failed read, which it logs.
async function readMerged(hash: string): Promise<void> {
  const id = repoId.value;
  const asking = mergedAsking;
  if (id === undefined || forgeContext.value === null || merged.value.get(hash) || asking.has(hash)) return;
  const read = generation;
  asking.add(hash);
  let change: ContainingChange | null;
  try {
    change = await props.api.forge.containingChange(id, hash);
  } catch (error) {
    console.error('[forge] main refused the containing merge request', error);
    return;
  } finally {
    asking.delete(hash);
  }
  if (read !== generation || forgeContext.value === null) return;
  merged.value.set(hash, change);
  triggerRef(merged);
}

// The commit details card (D32, D33): a non-modal card main shows in the overlay beside the sidebar without taking focus, so the
// history keeps its keys. One at a time; another commit's card replaces it in place. The shell reads the commit's details, CI
// and merged change and sends main each answer, and a fresh anchor as the list scrolls or the window resizes.
// Each request's number: a close answer for an earlier one never closes the card shown now.
let flyoutRequest = 0;
// a polite line said once as a card opens from none, since focus stays in the history
const flyoutAnnouncement = ref('');
// The open card's content as main last had it, and its anchor, so the view goes again only when its content changed and a
// frame that moved the card sends the anchor alone.
let sentView: CommitFlyoutView | undefined;
let sentAnchor = '';

// Each part is the same object until its answer changes, so the view is sent again only when one did.
function flyoutView(hash: string): CommitFlyoutView | undefined {
  const commit = commits.value.find((each) => each.hash === hash);
  if (!commit) return undefined;
  const ci = statuses.value.get(hash);
  const context = forgeContext.value;
  return {
    commit,
    details: details.value.get(hash) ?? DETAILS_LOADING,
    status: ci && ci.status !== 'none' ? ci : null,
    merged: merged.value.get(hash) ?? null,
    ...(context ? { forgeKind: context.kind } : {}),
  };
}

const sameView = (a: CommitFlyoutView, b: CommitFlyoutView | undefined): boolean =>
  b !== undefined && a.commit === b.commit && a.details === b.details && a.status === b.status && a.merged === b.merged && a.forgeKind === b.forgeKind;

const rectOf = (element: Element): OverlayRect => {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
};

// Shell CSS px. The row's rect comes from its place in the list, kept inside the list's box, since the virtual list unmounts
// a row scrolled away. The landmarks are found by their data-shell-region behaviour hooks, never by test ids.
function flyoutAnchor(hash: string): CommitFlyoutAnchor | undefined {
  const container = containerProps.ref.value;
  const index = rows.value.findIndex((row) => row.key === hash);
  const sidebar = container?.closest('[data-shell-region="sidebar"]');
  const dock = container?.closest('[data-shell-region="tools-dock"]');
  if (!container || index === -1 || !sidebar || !dock) return undefined;
  const box = container.getBoundingClientRect();
  const height = rowHeight.value;
  const y = Math.min(Math.max(box.top + index * height - container.scrollTop, box.top), Math.max(box.top, box.bottom - height));
  const title = document.querySelector('[data-shell-region="title-bar"]');
  return {
    sidebar: rectOf(sidebar),
    row: { x: box.left, y, width: box.width, height },
    dock: rectOf(dock),
    top: title ? title.getBoundingClientRect().bottom : 0,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}

function announceFlyout(text: string): void {
  flyoutAnnouncement.value = '';
  // the region empties first, so the same sentence on a later opening is announced again
  void nextTick(() => {
    flyoutAnnouncement.value = text;
  });
}

function openFlyout(hash: string): void {
  const id = repoId.value;
  if (id === undefined || flyout.value === hash) return;
  const state = details.value.get(hash);
  if (!state || state.state === 'failed') void readDetails(hash);
  const ci = statuses.value.get(hash);
  if (ci === undefined || ci?.status === 'error') void readStatus(hash, false);
  void readMerged(hash);
  const view = flyoutView(hash);
  const anchor = flyoutAnchor(hash);
  if (!view || !anchor) {
    console.error('[graph] the commit details card has no commit or no place to open', hash);
    return;
  }
  if (flyout.value === null) announceFlyout(t('graph.flyoutOpened'));
  flyout.value = hash;
  sentView = view;
  sentAnchor = JSON.stringify(anchor);
  const request = ++flyoutRequest;
  props.api.commitFlyout({ repoId: id, hash, anchor, view }).then((closed) => flyoutClosed(request, hash, closed), (error: unknown) => {
    console.error('[graph] main refused the commit details card', error);
    if (request === flyoutRequest) flyout.value = null;
  });
}

function flyoutClosed(request: number, hash: string, closed: CommitFlyoutClosed): void {
  if (request !== flyoutRequest || closed.reason === 'replaced') return;
  flyout.value = null;
  flyoutAnnouncement.value = '';
  // Escape or × in the card: main hands focus back to the shell, where the commit's row takes it.
  if (closed.reason === 'escape' || closed.reason === 'close') {
    const index = rows.value.findIndex((row) => row.key === hash);
    if (index !== -1) void focusRow(index);
  }
}

function closeFlyout(): void {
  if (flyout.value === null) return;
  flyout.value = null;
  sentView = undefined;
  flyoutRequest++;
  flyoutAnnouncement.value = '';
  props.api.closeCommitFlyout();
}

function sendFlyoutUpdate(): void {
  const hash = flyout.value;
  const id = repoId.value;
  if (hash === null || id === undefined) return;
  const view = flyoutView(hash);
  const anchor = flyoutAnchor(hash);
  if (!view || !anchor) {
    closeFlyout();
    return;
  }
  const placed = JSON.stringify(anchor);
  if (!sameView(view, sentView)) {
    sentView = view;
    sentAnchor = placed;
    props.api.updateCommitFlyout({ repoId: id, hash, anchor, view });
  } else if (placed !== sentAnchor) {
    sentAnchor = placed;
    props.api.moveCommitFlyout({ repoId: id, hash, anchor });
  }
}

// A scroll, a resize or a change of the rows (a reload, the root text size) sends at most one update per frame.
let flyoutFrame = 0;
function scheduleFlyoutUpdate(): void {
  if (flyout.value === null || flyoutFrame !== 0) return;
  flyoutFrame = requestAnimationFrame(() => {
    flyoutFrame = 0;
    sendFlyoutUpdate();
  });
}

watch([details, statuses, merged, forgeContext], sendFlyoutUpdate, { flush: 'post' });
watch([rows, rowHeight], scheduleFlyoutUpdate, { flush: 'post' });
useResizeObserver(tree, scheduleFlyoutUpdate);

// Main relays the card's Try again for a CI line that could not be read.
const stopFlyoutRetry = props.api.onCommitFlyoutRetry((asked) => {
  if (asked.repoId !== repoId.value || asked.hash !== flyout.value) return;
  void readStatus(asked.hash, true);
  void readMerged(asked.hash);
});

// A press anywhere in the shell but a commit row closes the card; a commit row's click shows that commit's instead.
function onShellPointerDown(event: PointerEvent): void {
  if (flyout.value === null) return;
  const container = containerProps.ref.value;
  if (event.target instanceof Element && container?.contains(event.target) && event.target.closest('[data-hash]')) return;
  closeFlyout();
}

// Focus leaving the history (F6, Shift+Tab into the Graph's own header, Tab on past the card) closes the card, which could
// cover where it went. Focus in the card is another view's, which this page never sees.
function onShellFocusIn(event: FocusEvent): void {
  if (flyout.value === null) return;
  if (event.target instanceof Node && containerProps.ref.value?.contains(event.target)) return;
  closeFlyout();
}

// Main gave the shell focus back from the card: backward to the history's row; forward to the first stop past the Graph pane
// in the dock's order on screen, as Tab from the history's last stop goes, which closes the card.
const stopFlyoutLeft = props.api.onCommitFlyoutLeft((left) => {
  if (left.repoId !== repoId.value || left.hash !== flyout.value) return;
  if (left.direction === 'forward') {
    toolsDock?.focusAfter('graph');
    return;
  }
  const container = containerProps.ref.value;
  const inHistory = container?.contains(document.activeElement) === true;
  if (inHistory && document.activeElement !== container) return;
  const index = rows.value.findIndex((row) => row.key === left.hash);
  if (index !== -1) void focusRow(index);
});

onMounted(() => {
  document.addEventListener('pointerdown', onShellPointerDown, true);
  document.addEventListener('focusin', onShellFocusIn);
  window.addEventListener('resize', scheduleFlyoutUpdate);
});

// The hovered commit's lane path stays lit while the other lanes fade.
const lit = computed(() => (hovered.value === null ? null : lanePath(rows.value, hovered.value)));

function onHover(row: GraphListRow, on: boolean): void {
  if (on) hovered.value = row.kind === 'commit' ? row.key : null;
  else if (hovered.value === row.key) hovered.value = null;
}

// The keyboard: a tree with a roving tabindex over the rows.
const focusedIndex = computed(() => Math.max(0, rows.value.findIndex((row) => row.key === focusedKey.value)));
const rowElement = (key: string): HTMLElement | null =>
  [...(containerProps.ref.value?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])].find((element) => element.dataset['rowKey'] === key) ?? null;

function revealIndex(index: number): void {
  const container = containerProps.ref.value;
  if (!container || index < 0) return;
  const height = rowHeight.value;
  const top = index * height;
  if (top < container.scrollTop) container.scrollTop = top;
  else if (top + height > container.scrollTop + container.clientHeight) container.scrollTop = top + height - container.clientHeight;
}

async function focusRow(index: number): Promise<void> {
  const clamped = Math.min(Math.max(index, 0), rows.value.length - 1);
  const row = rows.value[clamped];
  if (!row || (row.kind === 'more' && row.state === 'loading')) return;
  focusedKey.value = row.key;
  revealIndex(clamped);
  await nextTick();
  rowElement(row.key)?.focus({ preventScroll: true });
}

// A focused row the list scrolls out of view unmounts; the tree keeps focus so the keys still reach it.
watch(visibleRows, (list) => {
  const container = containerProps.ref.value;
  const key = focusedKey.value;
  if (!container || key === null || !container.contains(document.activeElement) || document.activeElement === container) return;
  if (!list.some(({ data }) => data.key === key)) container.focus({ preventScroll: true });
});

type Anchor = { left: number; top: number; width: number; height: number };
// One menu at a time: the context-menu key's keydown opens it, and the contextmenu event Windows sends on the key's release
// must not open a second.
let menuOpen = false;
async function showMenu(nodes: readonly ScmMenuNode[], label: string, anchor: Anchor, caption?: string): Promise<string | undefined> {
  const items = toOverlayMenu(nodes, (key) => t(`scm.${key}`));
  if (items.length === 0 || menuOpen) return undefined;
  menuOpen = true;
  try {
    const answer = await props.api.requestOverlay({
      kind: 'menu',
      label,
      anchor: { x: Math.max(0, anchor.left), y: Math.max(0, anchor.top), width: anchor.width, height: anchor.height },
      items,
      ...(caption !== undefined ? { caption } : {}),
    });
    return answer.kind === 'menu' ? answer.itemId : undefined;
  } finally {
    menuOpen = false;
  }
}

async function openCommitMenu(hash: string, anchor: Anchor): Promise<void> {
  const id = repoId.value;
  if (id === undefined) return;
  const commit = commits.value.find((each) => each.hash === hash);
  const nodes = graphCommitMenu({ hasUpstream: load.value?.headRefs.upstream !== undefined, hasBase: load.value?.headRefs.base !== undefined, operation: snapshot.value?.operation ?? null, hasForge: forgeContext.value !== null });
  const itemId = await showMenu(nodes, t('graph.rowMenu', { hash: hash.slice(0, 8) }), anchor, commit ? `${hash.slice(0, 8)} ${visibleText(commit.subject)}` : undefined);
  if (itemId === undefined) return;
  const action = actionOf(itemId);
  if (!isGraphCommitAction(action)) return;
  if (action === 'openCommitOnServer') await props.api.forge.link({ action: 'openCommit', repoId: id, sha: hash }).catch((error: unknown) => console.error('[forge] main refused to open the commit', error));
  else await call(graphCommitCall(action, id, hash));
}

async function openRefMenu(ref: ScmHistoryRef, rect: DOMRect): Promise<void> {
  const id = repoId.value;
  if (id === undefined) return;
  const nodes = graphRefMenu(ref, load.value?.headRefs.upstream?.id);
  const itemId = await showMenu(nodes, t('graph.refMenu', { name: visibleText(ref.name) }), rect);
  if (itemId === undefined) return;
  const action = actionOf(itemId);
  if (isGraphRefAction(action)) await call(graphRefCall(action, id, ref.id));
}

function openChanges(direction: 'incoming' | 'outgoing'): void {
  const id = repoId.value;
  if (id !== undefined) void run({ op: 'openGraphChanges', repoId: id, direction });
}

function activate(row: GraphListRow): void {
  if (row.kind === 'commit') openFlyout(row.key);
  else if (row.kind === 'changes') openChanges(row.direction);
  else if (row.kind === 'more') retryMore();
}

// A key that moves the focus while a card is open moves the card to the commit focused.
function move(index: number): void {
  void focusRow(index);
  const row = rows.value[Math.min(Math.max(index, 0), rows.value.length - 1)];
  if (flyout.value !== null && row?.kind === 'commit') openFlyout(row.key);
}

// The focused row's last tab stop: the row, or its last ref badge; undefined while the row is scrolled away.
function lastRowStop(): HTMLElement | undefined {
  const element = focusedKey.value === null ? null : rowElement(focusedKey.value);
  return element ? [element, ...element.querySelectorAll<HTMLElement>('[tabindex="0"]')].at(-1) : undefined;
}

// Tab from the focused row's last stop enters the open card; Shift+Tab stays in the shell.
function leavesRow(target: EventTarget | null): boolean {
  return target === containerProps.ref.value || (target !== null && lastRowStop() === target);
}

function onKeydown(event: KeyboardEvent): void {
  const index = focusedIndex.value;
  const row = rows.value[index];
  if (!row || event.ctrlKey || event.metaKey || event.altKey) return;
  const page = Math.max(1, Math.floor((containerProps.ref.value?.clientHeight ?? 0) / rowHeight.value) - 1);
  switch (event.key) {
    case 'ArrowDown': move(index + 1); break;
    case 'ArrowUp': move(index - 1); break;
    case 'PageDown': move(index + page); break;
    case 'PageUp': move(index - page); break;
    case 'Home': move(0); break;
    case 'End': move(rows.value.length - 1); break;
    case 'Tab':
      if (event.shiftKey || flyout.value === null || !leavesRow(event.target)) return;
      props.api.focusCommitFlyout();
      break;
    case 'Escape':
      if (flyout.value === null) return;
      closeFlyout();
      break;
    case 'Enter':
    case ' ':
      activate(row);
      break;
    case 'ContextMenu':
    case 'F10': {
      if (event.key === 'F10' && !event.shiftKey) return;
      if (row.kind === 'commit') void openCommitMenu(row.key, rowElement(row.key)?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 });
      break;
    }
    default:
      return;
  }
  event.preventDefault();
}

const pointAnchor = (event: MouseEvent): Anchor => ({ left: event.clientX, top: event.clientY, width: 0, height: 0 });

// The card of each view state the Graph cannot run in (A.4), as Source control's: untrusted and absent worded for the Graph.
const stateCard = computed<StateCard | undefined>(() => {
  const key = props.projectKey;
  const current = view.value;
  if (key === undefined) return undefined;
  if (status.value === 'untrusted') {
    return { id: 'untrusted', icon: ShieldAlert, tone: 'warning', text: t('graph.state.untrusted'), primary: { label: t('scm.state.untrusted.trust'), run: () => props.api.grantTrust(key) } };
  }
  if (current?.state === 'absent') {
    return { id: 'absent', icon: FolderX, tone: 'warning', text: t(`graph.state.absent.${current.presence === 'unavailable' ? 'unavailable' : 'missing'}`) };
  }
  return current?.state === 'gitMissing' ? scmStateCard(current, key, props.platform, t, { grantTrust: (projectKey) => props.api.grantTrust(projectKey), run }) : undefined;
});

onBeforeUnmount(() => {
  closeFlyout();
  stopFlyoutRetry();
  stopFlyoutLeft();
  document.removeEventListener('pointerdown', onShellPointerDown, true);
  document.removeEventListener('focusin', onShellFocusIn);
  window.removeEventListener('resize', scheduleFlyoutUpdate);
  cancelAnimationFrame(flyoutFrame);
  stopArtifacts();
  stopForge();
  clearInterval(ageTimer);
  clearTimeout(haloTimer);
  clearTimeout(flashTimer);
  for (const timer of arrivalTimers) clearTimeout(timer);
});

const toolbarButton = `${TOOLBAR_BUTTON} disabled:opacity-40`;
// Pull and Push give way first in a narrow pane header (Source control's sync does both).
const SYNC_ACTION = '@max-[20rem]/ph:hidden';
const raw = <T,>(value: T): T => toRaw(value);
</script>

<template>
  <ToolPane
    ref="section"
    tool="graph"
    :collapsed="collapsed"
    data-testid="graph-section"
    :has-chip="!!repo && !untrusted"
  >
    <template
      v-if="repo && !untrusted"
      #badge
    >
      <Transition name="t-badge">
        <span
          v-if="outdated"
          data-testid="graph-outdated"
          :title="t('graph.outdatedTitle')"
          class="ms-1 flex h-4 shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] px-1.5 text-10 font-medium tracking-normal text-(--d-warning-text) normal-case"
        >
          <span
            aria-hidden="true"
            class="size-1.5 rounded-full bg-(--d-warning-fill)"
          />{{ t('graph.outdated') }}
        </span>
      </Transition>
    </template>
    <template
      v-if="repo && !untrusted"
      #chip
    >
      <button
        type="button"
        data-testid="graph-ref-chip"
        :aria-label="t('graph.refChipAria', { choice: chip })"
        :title="t('graph.refChipAria', { choice: chip })"
        aria-haspopup="dialog"
        :aria-expanded="pickerOpen"
        class="flex h-5 max-w-full min-w-0 items-center gap-1 rounded-5 px-1.5 font-mono text-10.5 text-(--d-faint) hover:bg-(--d-border2) hover:text-(--d-text) focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] focus-visible:outline-hidden"
        :class="pickerOpen ? 'bg-(--d-border2) text-(--d-text)' : ''"
        @click.stop="openPicker"
      >
        <GitBranch
          aria-hidden="true"
          class="size-2.5 shrink-0"
        />
        <span
          data-testid="graph-ref-chip-label"
          class="inline-grid"
          :class="[CHIP_LABEL_FOLD, chipNamesRef ? 'min-w-0' : 'shrink-0']"
        >
          <Transition
            name="t-morph"
            @before-leave="retire"
          >
            <span
              :key="chip"
              data-testid="graph-ref-chip-text"
              class="[grid-area:1/1]"
              :class="chipNamesRef ? 'truncate' : 'whitespace-nowrap'"
            >{{ chip }}</span>
          </Transition>
        </span>
      </button>
    </template>
    <template
      v-if="repo && !untrusted"
      #actions
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-go-to-current"
        :disabled="!canGoToCurrent"
        :class="toolbarButton"
        :aria-label="t('graph.goToCurrent')"
        :title="t('graph.goToCurrent')"
        @click="goToCurrent"
      >
        <Crosshair aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-refresh"
        :aria-busy="loading || undefined"
        :class="toolbarButton"
        :aria-label="t('graph.refresh')"
        :title="t('graph.refresh')"
        @click="refresh"
      >
        <span
          ref="spinner"
          aria-hidden="true"
          class="inline-flex"
          :class="loading ? 'd-spinning' : settle ? 'd-settle' : ''"
          :style="settle ? { '--settle-from': `${settle.from}deg`, '--settle-time': `${settle.time}s` } : undefined"
          @animationend.self="settle = null"
        ><RefreshCw /></span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-fetch"
        :disabled="!hasRemotes"
        :class="toolbarButton"
        :aria-label="t('graph.fetchAll')"
        :title="t('graph.fetchAll')"
        @click="repoId && run({ op: 'fetch', repoId, scope: 'all' })"
      >
        <CloudDownload aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-pull"
        :disabled="!upstream"
        :class="[toolbarButton, SYNC_ACTION]"
        :aria-label="t('graph.pull')"
        :title="t('graph.pull')"
        @click="repoId && run({ op: 'pull', repoId, rebase: false })"
      >
        <ArrowDownToLine aria-hidden="true" />
      </Button>
      <Button
        v-if="upstream"
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-push"
        :class="[toolbarButton, SYNC_ACTION]"
        :aria-label="t('graph.push')"
        :title="t('graph.push')"
        @click="repoId && run({ op: 'push', repoId, to: false, force: false, followTags: false })"
      >
        <ArrowUpFromLine aria-hidden="true" />
      </Button>
      <Button
        v-else
        type="button"
        variant="ghost"
        size="icon-sm"
        data-testid="graph-publish"
        :disabled="!onBranch || !hasRemotes"
        :class="[toolbarButton, SYNC_ACTION]"
        :aria-label="t('graph.publish')"
        :title="t('graph.publish')"
        @click="repoId && run({ op: 'publish', repoId })"
      >
        <CloudUpload aria-hidden="true" />
      </Button>
    </template>

    <Transition
      name="t-fade"
      mode="out-in"
    >
      <ScmStateCard
        v-if="stateCard"
        :key="stateCard.id"
        :card="stateCard"
      />
      <div
        v-else-if="repo && (status === 'empty' || status === 'failed')"
        :key="status"
        data-testid="graph-state"
        :data-state="status"
        class="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pt-3.5 pb-4"
      >
        <component
          :is="status === 'empty' ? GitCommitHorizontal : TriangleAlert"
          aria-hidden="true"
          class="d-state-icon size-6.5"
          :class="status === 'empty' ? 'text-(--d-faint)' : 'text-(--d-warning)'"
        />
        <p class="text-12.5 text-pretty text-(--d-muted)">
          {{ t(status === 'empty' ? 'graph.state.empty' : 'graph.state.failed') }}
        </p>
      </div>
      <!-- The skeleton fades in only when the first page takes a moment, so a fast load never flashes it; its sweep moves by transform. -->
      <div
        v-else-if="repo && status === 'loading'"
        key="skeleton"
        data-testid="graph-skeleton"
        role="status"
        :aria-label="t('graph.loading')"
        class="flex d-fade-in [--enter-delay:.12s] flex-col px-1.5"
      >
        <div
          v-for="index in SKELETON_ROWS"
          :key="index"
          aria-hidden="true"
          class="flex items-center gap-1.5 pr-1.5"
          :style="{ height: `${rowHeight}px` }"
        >
          <span class="ml-0.5 w-3 shrink-0" />
          <svg
            class="shrink-0"
            :width="lane.width * 2"
            :height="rowHeight"
          >
            <g :transform="`translate(${lane.offset} 0)`">
              <path
                :d="skeletonLane(index)"
                fill="none"
                :stroke-width="lane.stroke"
                stroke="var(--d-border2)"
              />
              <circle
                :cx="lane.width"
                :cy="rowHeight / 2"
                :r="skeletonRadius"
                fill="none"
                stroke="var(--d-border2)"
                :stroke-width="lane.stroke"
              />
            </g>
          </svg>
          <!-- The sweep runs down the rows as a wave, each row --row steps after the one above. -->
          <span
            class="d-skeleton-bar relative h-2 rounded-5 bg-(--d-hover)"
            :style="{ width: `${[62, 48, 70, 40, 56, 44][index - 1]}%`, '--row': String(index - 1) }"
          />
          <span class="flex-1" />
          <span
            class="d-skeleton-bar relative h-2 w-8 rounded-5 bg-(--d-hover)"
            :style="{ '--row': String(index - 1) }"
          />
        </div>
      </div>
      <div
        v-else-if="repo && status === 'ready'"
        key="tree"
        class="relative flex min-h-0 flex-1 flex-col"
      >
        <!-- A virtualized tree (commits, roving tabindex); no shadcn part virtualizes a tree. -->
        <div
          v-bind="containerProps"
          :id="treeId"
          role="tree"
          tabindex="-1"
          data-testid="graph-tree"
          :aria-label="t('graph.treeLabel')"
          :aria-describedby="helpId"
          :aria-busy="loading || loadingMore || undefined"
          class="relative min-h-0 flex-1 overflow-x-hidden px-1.5 pb-2 focus-visible:outline-hidden"
          @keydown="onKeydown"
          @scroll.passive="onScroll"
          @pointerleave="hovered = null"
        >
          <div v-bind="wrapperProps">
            <div class="relative">
              <div
                v-for="{ data: row, index } in visibleRows"
                :key="row.key"
                role="none"
              >
                <GraphRow
                  v-if="row.kind === 'commit' || row.kind === 'changes'"
                  :id="`${treeId}-${index}`"
                  :row="row"
                  :set-size="laneCount"
                  :current="index === focusedIndex"
                  :height="rowHeight"
                  :lane="lane"
                  :lit="lit"
                  :hovered="hovered === row.key"
                  :open="flyout === row.key"
                  :time="row.kind === 'commit' ? shortTimeOf(row.row.commit!.authorDate) : ''"
                  :time-title="row.kind === 'commit' ? timeOf(row.row.commit!.authorDate) : ''"
                  :subject-width="row.kind === 'commit' ? subjectWidth(row.row.commit!.subject) : 0"
                  :count="row.kind === 'changes' ? (row.direction === 'incoming' ? load?.behind : load?.ahead) : undefined"
                  :upstream="upstreamName"
                  :arrival="arrivals.get(row.key)"
                  :halo="halo === row.key"
                  :flash="flash === row.key"
                  v-bind="row.kind === 'commit' ? avatarOf(row.row.commit!) : {}"
                  @avatar-failed="row.kind === 'commit' && avatarFailed(row.row.commit!)"
                  @details="focusedKey = row.key; openFlyout(row.key)"
                  @open="row.kind === 'changes' && openChanges(row.direction)"
                  @menu="openCommitMenu(row.key, pointAnchor($event))"
                  @ref-menu="(ref, rect) => openRefMenu(raw(ref), rect)"
                  @focus="focusedKey = row.key"
                  @hover="(on) => onHover(row, on)"
                />
                <div
                  v-else-if="row.state === 'loading'"
                  role="none"
                  data-testid="graph-more"
                  data-state="loading"
                  class="flex items-center gap-1.5 px-6 text-11 text-(--d-faint)"
                  :style="{ height: `${rowHeight}px` }"
                >
                  <RefreshCw
                    aria-hidden="true"
                    class="d-spinning size-3"
                  />{{ t('graph.loadingMore') }}
                </div>
                <!-- A tree row like the commits, so the keyboard reaches it; Enter or Space reads the page again. -->
                <div
                  v-else
                  :id="`${treeId}-${index}`"
                  role="treeitem"
                  aria-level="1"
                  data-testid="graph-more"
                  data-state="failed"
                  :data-row-key="row.key"
                  :tabindex="index === focusedIndex ? 0 : -1"
                  class="flex items-center gap-1.5 rounded-6 pr-1.5 pl-6 text-11 text-(--d-warning-text) focus-visible:outline-hidden focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)]"
                  :style="{ height: `${rowHeight}px` }"
                  @focus="focusedKey = row.key"
                >
                  <TriangleAlert
                    aria-hidden="true"
                    class="size-3 shrink-0"
                  />
                  <span class="min-w-0 flex-1 truncate">{{ t('graph.loadMoreFailed') }}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    tabindex="-1"
                    data-testid="graph-more-retry"
                    class="d-press h-5 shrink-0 rounded-5 px-1.5 text-11 font-normal text-(--d-accent-text) hover:bg-(--d-accent-soft) hover:text-(--d-accent-text)"
                    @click.stop="focusedKey = row.key; retryMore()"
                  >
                    {{ t('graph.retry') }}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <p
          :id="helpId"
          class="sr-only"
        >
          {{ t('graph.keyboardHelp') }}
        </p>
        <p
          role="status"
          aria-live="polite"
          data-testid="graph-flyout-announcement"
          class="sr-only"
        >
          {{ flyoutAnnouncement }}
        </p>
      </div>
    </Transition>
  </ToolPane>
</template>
