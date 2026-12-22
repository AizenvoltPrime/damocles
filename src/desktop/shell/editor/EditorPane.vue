<script setup lang="ts">
import { computed, inject, ref, watch, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { AtSign, CircleAlert, ExternalLink, FolderSearch, LoaderCircle, Maximize2, Minimize2, MousePointerClick, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { useOverlayEscape } from '@/composables/useOverlayEscape';
import type { DamoclesShellApi, FileRef, ShellEditorTab, ShellMediaViewer, ShellPdfViewer, ShellState } from '../../preload/shell-channels';
import PaneGrip from '../layout/PaneGrip.vue';
import { EDITOR_STORE } from './editor-store';
import { editorTabElement } from './page-focus';
import { tabFocusTarget, TEXT_KINDS } from './tab-focus';
import EditorTabs from './EditorTabs.vue';
import Breadcrumbs from './Breadcrumbs.vue';
import { placeOf, tabFileName, tabPlaces } from './editor-place';
import { tabHostName } from './tab-labels';
import ConflictBar from './ConflictBar.vue';
import CodeEditor from './CodeEditor.vue';
import DiffEditor from './DiffEditor.vue';
import MarkdownPreview from './MarkdownPreview.vue';
import ImagePreview from './ImagePreview.vue';
import BrowserTab from './BrowserTab.vue';
import DesignPreviewTab from './DesignPreviewTab.vue';
import HtmlPreviewTab from './HtmlPreviewTab.vue';
import MediaViewerTab from './MediaViewerTab.vue';
import PdfViewerTab from './PdfViewerTab.vue';
import OfflinePlaceholder from './OfflinePlaceholder.vue';
import ArtifactTab from './ArtifactTab.vue';
import ArtifactGalleryTab from './ArtifactGalleryTab.vue';
import { chatTitleText } from '../components/chat-title';
import SearchEditorTab from './SearchEditorTab.vue';
import ScmChangesTab from './ScmChangesTab.vue';
import PatchChangesTab from './PatchChangesTab.vue';
import ChatReviewTab from './ChatReviewTab.vue';
import TimelineTab from './TimelineTab.vue';
import MergeEditor from './merge/MergeEditor.vue';
import JobLogTab from '../forge/JobLogTab.vue';
import NotDisplayedNotice from './NotDisplayedNotice.vue';
import LoadFailedNotice from './LoadFailedNotice.vue';
import { parseRootKey } from '../../preload/folder-root';
import { gridAreas, slotOf } from '../layout/layout-model';
import { TERMINAL_STORE } from '../terminal/terminal-store';

const props = defineProps<{ api: DamoclesShellApi; state: ShellState }>();
const emit = defineEmits<{ revealInFiles: [file: FileRef] }>();
const { t } = useI18n();
const store = inject(EDITOR_STORE)!;
const terminals = inject(TERMINAL_STORE)!;

const root = ref<HTMLElement | null>(null);
const tab = computed(() => store.activeTab.value);
// A tab's key is its root's (D31); its breadcrumb names the place first, then the project.
const projectName = computed(() => props.state.projects.find((project) => project.key === parseRootKey(tab.value?.projectKey)?.projectKey)?.name);
const outsideHostName = computed(() => (tab.value?.host === undefined ? undefined : tabHostName(tab.value, props.state.projects, props.state.hosts)));
const place = computed(() => (tab.value ? placeOf(tab.value, tabPlaces(store.tabs.value)) : undefined));
const notDisplayed = computed(() => {
  const documentId = tab.value?.kind === 'notDisplayed' ? tab.value.documentId : undefined;
  const content = documentId === undefined ? undefined : store.contents.value.get(documentId);
  return content?.kind === 'notDisplayed' ? content : undefined;
});
// Open Anyway sends the document's text before the tab that turns into a code tab.
const openedAnyway = computed(() => tab.value?.kind === 'notDisplayed' && tab.value.documentId !== undefined && store.contents.value.get(tab.value.documentId)?.kind === 'text');
// A text tab's content is loaded here too, since a remote file whose host is offline shows a placeholder, never the editor.
const loadsHere = (current: ShellEditorTab | null): current is ShellEditorTab & { documentId: string } =>
  current !== null && current.documentId !== undefined && (current.kind === 'notDisplayed' || TEXT_KINDS.has(current.kind));
watch(tab, (current) => {
  if (loadsHere(current)) void store.loadShown(current.documentId);
}, { immediate: true });
const loadFailure = computed(() => (loadsHere(tab.value) && store.loadFailed(tab.value.documentId) ? tab.value : undefined));
// A remote file whose host is not connected, or whose server cannot follow the link on its path: main answers a placeholder
// until a connection opens the file and the tab gets a new document.
const offline = computed(() => {
  const documentId = tab.value && TEXT_KINDS.has(tab.value.kind) ? tab.value.documentId : undefined;
  const content = documentId === undefined ? undefined : store.contents.value.get(documentId);
  return content?.kind === 'offline' ? content : undefined;
});

// The shown tab's text editor; unavailable once its attempt to show the tab ended with nothing to show, until its next one.
const shownEditor = ref<{ readonly unavailable: boolean } | null>(null);
// Focus asked for the shown tab goes to the tab in the strip unless its editor takes it; after the render, so the tab is there.
const focusesItself = computed(() => openedAnyway.value || (tab.value !== null && tabFocusTarget(tab.value) === 'editor' && shownEditor.value?.unavailable !== true));
watch([store.focusRequest, tab, focusesItself], ([request, current, own]) => {
  if (own || !current || request?.tabId !== current.id) return;
  if (store.takeFocus(current.id)) editorTabElement(current.id)?.focus();
}, { flush: 'post' });

const diffTab = computed(() => (tab.value?.diff ? (tab.value as ShellEditorTab & { diff: NonNullable<ShellEditorTab['diff']> }) : undefined));
const searchEditorTab = computed(() => (tab.value?.searchEditor && tab.value.documentId !== undefined ? (tab.value as ShellEditorTab & { searchEditor: NonNullable<ShellEditorTab['searchEditor']> }) : undefined));
const changesTab = computed(() => (tab.value?.changes ? (tab.value as ShellEditorTab & { changes: NonNullable<ShellEditorTab['changes']> }) : undefined));
const patchTab = computed(() => (tab.value?.patch ? (tab.value as ShellEditorTab & { patch: NonNullable<ShellEditorTab['patch']> }) : undefined));
const browserTab = computed(() => (tab.value?.browser ? (tab.value as ShellEditorTab & { browser: NonNullable<ShellEditorTab['browser']> }) : undefined));
const designPreviewTab = computed(() => (tab.value?.designPreview ? (tab.value as ShellEditorTab & { designPreview: NonNullable<ShellEditorTab['designPreview']> }) : undefined));
const htmlPreviewTab = computed(() => (tab.value?.htmlPreview ? (tab.value as ShellEditorTab & { htmlPreview: NonNullable<ShellEditorTab['htmlPreview']> }) : undefined));
const mediaTab = computed(() => (tab.value?.viewer?.kind === 'media' && tab.value.kind === 'media' ? (tab.value as ShellEditorTab & { viewer: ShellMediaViewer }) : undefined));
const pdfTab = computed(() => (tab.value?.viewer?.kind === 'pdf' && tab.value.kind === 'pdf' ? (tab.value as ShellEditorTab & { viewer: ShellPdfViewer }) : undefined));
const artifactTab = computed(() => (tab.value?.artifact ? (tab.value as ShellEditorTab & { artifact: NonNullable<ShellEditorTab['artifact']> }) : undefined));
const artifactGalleryTab = computed(() => (tab.value?.artifactGallery ? (tab.value as ShellEditorTab & { artifactGallery: NonNullable<ShellEditorTab['artifactGallery']> }) : undefined));
const reviewTab = computed(() => (tab.value?.review ? (tab.value as ShellEditorTab & { review: NonNullable<ShellEditorTab['review']> }) : undefined));
const timelineTab = computed(() => (tab.value?.timeline && tab.value.kind === 'timeline' ? (tab.value as ShellEditorTab & { timeline: NonNullable<ShellEditorTab['timeline']> }) : undefined));
const jobLogTab = computed(() => (tab.value?.jobLog && tab.value.kind === 'jobLog' ? (tab.value as ShellEditorTab & { jobLog: NonNullable<ShellEditorTab['jobLog']> }) : undefined));
const mergeTab = computed(() => (tab.value?.merge ? (tab.value as ShellEditorTab & { merge: NonNullable<ShellEditorTab['merge']> }) : undefined));
// Tabs that are no file of their own: no mention and no breadcrumbs; each names what it shows in its own header or tab.
const OWN_HEADER_KINDS: ReadonlySet<ShellEditorTab['kind']> = new Set(['changes', 'review', 'timeline', 'merge', 'terminal', 'jobLog', 'artifact', 'artifactGallery']);

// One host per terminal tab, kept while the tab is open, so the terminal's teleported view never loses its parent when
// another tab shows; the terminal pane renders the view itself (TerminalPanes.vue).
const terminalTabs = computed(() => store.tabs.value.flatMap((candidate) => (candidate.terminal ? [{ tabId: candidate.id, terminalId: candidate.terminal.id }] : [])));
const hostElements = new Map<string, HTMLElement>();
function setHost(terminalId: string, element: unknown): void {
  if (element instanceof HTMLElement) {
    if (hostElements.get(terminalId) === element) return;
    hostElements.set(terminalId, element);
  } else if (!hostElements.delete(terminalId)) return;
  terminals.editorHosts.value = new Map(hostElements);
}
const editorVisible = computed(() => gridAreas(props.state.layout.grid)[slotOf(props.state.layout.grid, 'editor')]);
watchEffect(() => {
  terminals.editorShown.value = editorVisible.value && tab.value?.terminal ? tab.value.terminal.id : null;
});
// A design preview is a file (main mentions its path in the design chat), but it names it in its own toolbar.
const showsBreadcrumbs = computed(() => tab.value !== null && !OWN_HEADER_KINDS.has(tab.value.kind) && tab.value.kind !== 'designPreview');
// A design preview knows its file's path only once main read the screen's info.
const canMention = computed(() => tab.value !== null && tab.value.kind !== 'untitled' && tab.value.kind !== 'diff' && tab.value.kind !== 'browser' && !OWN_HEADER_KINDS.has(tab.value.kind)
  && (tab.value.designPreview === undefined || tab.value.designPreview.info !== undefined));
const formatting = computed(() => tab.value?.documentId !== undefined && store.formatting.value.has(tab.value.documentId));
const conflictBusy = ref(false);

async function resolve(action: 'compare' | 'overwrite' | 'revert'): Promise<void> {
  if (!tab.value) return;
  conflictBusy.value = true;
  try {
    await store.resolveConflict(tab.value, action);
  } finally {
    conflictBusy.value = false;
  }
}

// The focus overlay grows the pane over the window (d-zoom) and shrinks it back before it returns to its slot.
const focusPhase = ref<'off' | 'on' | 'leaving'>('off');
watch(store.focusOverlay, (open) => {
  focusPhase.value = open ? 'on' : focusPhase.value === 'on' ? 'leaving' : 'off';
});
function onAnimationEnd(event: AnimationEvent): void {
  if (event.target === root.value && focusPhase.value === 'leaving') focusPhase.value = 'off';
}
// The focus overlay is a layer of the overlay stack, which gives it Escape and its z-index, so popper content inside it
// (usePopperZIndex) paints above it.
const focusLayer = useOverlayEscape(() => void store.setFocusOverlay(false), { active: () => store.focusOverlay.value, root: () => root.value });

// F6 parts: focus anywhere in the pane is the editor part.
function onFocusIn(): void {
  props.api.reportFocusedPart('editor');
}

// Focus leaving the pane, the window's included, triggers auto save on focus change, as the editor control's blur does.
function onFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Node && root.value?.contains(event.relatedTarget)) return;
  props.api.reportFocusedPart(null);
  store.saveOnFocusChange();
}

// A toggle keeps one name and says its state through aria-pressed; the tooltip names what a click does.
const focusTitle = computed(() => (store.focusOverlay.value ? t('editor.focus.back') : t('editor.focus.open')));
</script>

<template>
  <section
    ref="root"
    data-testid="editor-pane"
    :aria-label="t('editor.label')"
    :data-focus-overlay="focusPhase !== 'off' ? focusPhase : undefined"
    class="editor-pane flex size-full min-h-0 min-w-0 flex-col overflow-hidden"
    :class="focusPhase === 'off' ? 'bg-(--d-pane-editor)' : focusPhase === 'on' ? 'editor-focus bg-[rgb(from_var(--d-pane-editor)_r_g_b/1)]' : 'editor-focus editor-focus-leave bg-[rgb(from_var(--d-pane-editor)_r_g_b/1)]'"
    :style="focusPhase === 'off' ? undefined : { zIndex: focusLayer.zIndex.value }"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
    @animationend="onAnimationEnd"
  >
    <!-- The chat header's height (h-11.5), background and border, so the pane tops read as one row across the grid. -->
    <header
      class="flex h-11.5 shrink-0 items-stretch border-b border-(--d-border)"
      :class="focusPhase === 'off' ? 'bg-(--d-pane-editor-header)' : 'bg-[rgb(from_var(--d-pane-editor-header)_r_g_b/1)]'"
    >
      <span class="flex w-4 shrink-0 items-center justify-center">
        <PaneGrip
          pane="editor"
          class="h-5 w-3"
        />
      </span>
      <EditorTabs
        :api="api"
        :close-shortcut="state.shortcuts.closeEditor"
        :move-shortcuts="{ left: state.shortcuts.moveTabLeft, right: state.shortcuts.moveTabRight }"
        :projects="state.projects"
        :hosts="state.hosts"
        @reveal-in-files="emit('revealInFiles', $event)"
        @focus-overlay="store.setFocusOverlay(true)"
      />
      <div class="flex shrink-0 items-center gap-0.5 border-l border-(--d-border) px-1.5">
        <Button
          variant="ghost"
          size="icon"
          data-testid="editor-mention"
          class="d-press size-6.5 rounded-md text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3.5"
          :disabled="!canMention"
          :aria-label="t('editor.mention')"
          :title="t('editor.mention')"
          @click="tab && api.mentionTab(tab.id)"
        >
          <AtSign aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          data-testid="editor-focus-toggle"
          class="d-press size-6.5 rounded-md text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3.5"
          :disabled="!tab"
          :aria-label="t('editor.focus.label')"
          :title="focusTitle"
          :aria-pressed="store.focusOverlay.value"
          @click="store.setFocusOverlay(!store.focusOverlay.value)"
        >
          <Minimize2
            v-if="store.focusOverlay.value"
            aria-hidden="true"
          />
          <Maximize2
            v-else
            aria-hidden="true"
          />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          data-testid="editor-close-pane"
          class="d-press size-6.5 rounded-md text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3.5"
          :aria-label="t('editor.closePane')"
          :title="t('editor.closePane')"
          @click="store.setFocusOverlay(false); api.toggleEditor()"
        >
          <X aria-hidden="true" />
        </Button>
      </div>
    </header>

    <div
      v-if="!tab"
      data-testid="editor-empty"
      class="pane-empty d-fade-in flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center"
    >
      <span class="flex size-10 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-faint)">
        <MousePointerClick
          aria-hidden="true"
          class="size-5"
        />
      </span>
      <p class="text-12.5 text-(--d-muted)">
        {{ t('editor.empty') }}
      </p>
      <p class="text-11.5 text-(--d-faint)">
        {{ t('editor.emptyHint', { shortcut: state.shortcuts.quickOpen }) }}
      </p>
    </div>

    <template v-else>
      <!-- A changes tab names its group in its own header and is no file, so it has no breadcrumbs. -->
      <Breadcrumbs
        v-if="showsBreadcrumbs"
        :tab="tab"
        :project-name="projectName"
        :host-name="outsideHostName"
        :place="place"
        :diff-stats="store.diffStats.value.get(tab.id)"
      >
        <!-- A status chip, which no shadcn part draws; the store sets formatting only past FORMATTING_INDICATOR_DELAY_MS. -->
        <span
          role="status"
          class="flex shrink-0 items-center"
        >
          <Transition name="t-pop">
            <span
              v-if="formatting"
              data-testid="editor-formatting"
              class="flex items-center gap-1 rounded-full bg-(--d-accent-soft) py-0.5 pr-2 pl-1.5 text-10.5 font-medium text-(--d-accent-text)"
            >
              <LoaderCircle
                aria-hidden="true"
                class="d-spinning size-2.75"
              />{{ t('editor.formatting') }}
            </span>
          </Transition>
        </span>
      </Breadcrumbs>
      <Transition name="t-up">
        <!-- A media or PDF tab says its own change on disk, with Reload. -->
        <ConflictBar
          v-if="tab.conflict && tab.kind !== 'media' && tab.kind !== 'pdf'"
          :name="tabFileName(tab)"
          :compare="tab.diff?.conflictCompare === true"
          :busy="conflictBusy"
          @resolve="resolve"
        />
      </Transition>
      <div
        v-if="store.saveError.value?.tabId === tab.id"
        role="alert"
        data-testid="editor-save-error"
        class="flex shrink-0 items-center gap-2 border-b border-(--d-border) bg-(--strip-danger) px-3.5 py-1.5 text-12 text-(--d-danger-text)"
      >
        <CircleAlert
          aria-hidden="true"
          class="size-3.5 shrink-0"
        />
        <span class="min-w-0 flex-1 wrap-break-word">{{ store.saveError.value.message }}</span>
      </div>
    </template>
    <!-- Always rendered: a terminal host must never unmount under its teleported view, whatever the active tab. -->
    <div
      v-show="tab"
      id="editor-panel"
      role="tabpanel"
      :aria-labelledby="tab ? `editor-tab-${tab.id}` : undefined"
      class="relative min-h-0 flex-1"
    >
      <div
        v-for="host in terminalTabs"
        v-show="host.tabId === tab?.id"
        :id="`terminal-editor-host-${host.terminalId}`"
        :key="host.tabId"
        :ref="(element) => setHost(host.terminalId, element)"
        data-testid="terminal-editor-host"
        :data-terminal-id="host.terminalId"
        class="absolute inset-0"
      />
      <template v-if="tab">
        <LoadFailedNotice
          v-if="loadFailure"
          :tab="loadFailure"
        />
        <OfflinePlaceholder
          v-else-if="offline"
          :api="api"
          :host-name="offline.hostName"
          :host-id="offline.hostId"
          :update-text="offline.updateServer ? t('remote.editor.updateServer', { name: offline.hostName }) : undefined"
        />
        <CodeEditor
          v-if="TEXT_KINDS.has(tab.kind)"
          v-show="!offline && !loadFailure"
          ref="shownEditor"
          :api="api"
          :tab="tab"
          :menu-shortcuts="state.shortcuts.editorMenu"
          :platform="state.platform"
        />
        <SearchEditorTab
          v-else-if="searchEditorTab"
          ref="shownEditor"
          :api="api"
          :tab="searchEditorTab"
          :platform="state.platform"
          :settings="state.search"
          :details-shortcut="state.shortcuts.toggleQueryDetails"
          :menu-shortcuts="state.shortcuts.editorMenu"
        />
        <DiffEditor
          v-else-if="diffTab"
          :key="diffTab.id"
          ref="shownEditor"
          :api="api"
          :tab="diffTab"
          :menu-shortcuts="state.shortcuts.editorMenu"
        />
        <MarkdownPreview
          v-else-if="tab.kind === 'markdownPreview'"
          :key="tab.id"
          :api="api"
          :tab="tab"
        />
        <ImagePreview
          v-else-if="tab.kind === 'image'"
          :key="tab.id"
          :tab="tab"
        />
        <ScmChangesTab
          v-else-if="changesTab"
          :key="changesTab.id"
          :tab="changesTab"
        />
        <PatchChangesTab
          v-else-if="patchTab"
          :key="patchTab.id"
          :api="api"
          :tab="patchTab"
        />
        <ChatReviewTab
          v-else-if="reviewTab"
          :key="reviewTab.id"
          :api="api"
          :tab="reviewTab"
          :platform="state.platform"
        />
        <TimelineTab
          v-else-if="timelineTab"
          :key="timelineTab.id"
          :api="api"
          :tab="timelineTab"
        />
        <JobLogTab
          v-else-if="jobLogTab"
          :key="jobLogTab.id"
          :api="api"
          :tab="jobLogTab"
        />
        <MergeEditor
          v-else-if="mergeTab"
          :key="mergeTab.id"
          ref="shownEditor"
          :api="api"
          :tab="mergeTab"
        />
        <BrowserTab
          v-else-if="browserTab"
          :api="api"
          :tab="browserTab"
        />
        <DesignPreviewTab
          v-else-if="designPreviewTab"
          :key="designPreviewTab.id"
          :api="api"
          :tab="designPreviewTab"
          :platform="state.platform"
        />
        <!-- Keyed, so switching between two previews reports the old one's page area gone before the new one's. -->
        <HtmlPreviewTab
          v-else-if="htmlPreviewTab"
          :key="htmlPreviewTab.id"
          :api="api"
          :tab="htmlPreviewTab"
        />
        <!-- Keyed, so switching between two artifacts reports the old one's page area gone before the new one's. -->
        <ArtifactTab
          v-else-if="artifactTab"
          :key="artifactTab.id"
          :api="api"
          :tab="artifactTab"
          :host-title="chatTitleText(state.selectedChat, t)"
        />
        <ArtifactGalleryTab
          v-else-if="artifactGalleryTab"
          :key="artifactGalleryTab.id"
          :api="api"
          :tab="artifactGalleryTab"
          :host-name="tabHostName({ host: artifactGalleryTab.artifactGallery.authority }, state.projects, state.hosts)"
        />
        <!-- Keyed, so switching between two media tabs reports the old one's view area gone before the new one's. -->
        <MediaViewerTab
          v-else-if="mediaTab"
          :key="mediaTab.id"
          :api="api"
          :tab="mediaTab"
        />
        <!-- Keyed, so switching between two PDF tabs reports the old one's view area gone before the new one's. -->
        <PdfViewerTab
          v-else-if="pdfTab"
          :key="pdfTab.id"
          :api="api"
          :tab="pdfTab"
          :platform="state.platform"
        />
        <NotDisplayedNotice
          v-else-if="!openedAnyway && tab.kind !== 'terminal'"
          :key="tab.id"
          data-testid="editor-not-displayed"
          :reason="notDisplayed?.reason ?? 'binary'"
          :bytes="notDisplayed?.bytes"
        >
          <div
            v-if="notDisplayed?.openAnyway || tab.revealable"
            class="mt-1 flex flex-wrap justify-center gap-2"
          >
            <Button
              v-if="notDisplayed?.openAnyway"
              size="sm"
              variant="outline"
              data-testid="editor-open-anyway"
              class="d-press h-7 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-3 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) [&_svg]:size-3.5"
              @click="api.editorTab({ action: 'openAnyway', tabId: tab.id })"
            >
              <ExternalLink aria-hidden="true" />{{ t('editor.notDisplayed.openAnyway') }}
            </Button>
            <Button
              v-if="tab.revealable"
              size="sm"
              variant="outline"
              data-testid="editor-reveal"
              class="d-press h-7 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-3 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) [&_svg]:size-3.5"
              @click="api.editorTab({ action: 'revealInExplorer', tabId: tab.id })"
            >
              <FolderSearch aria-hidden="true" />{{ t('editor.menu.revealInExplorer') }}
            </Button>
          </div>
        </NotDisplayedNotice>
      </template>
    </div>
  </section>
</template>
