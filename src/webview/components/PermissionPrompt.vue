<script setup lang="ts">
import { ref, computed, watch, useId, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { ListboxRoot, ListboxItem } from 'reka-ui';
import DockPromptOptions from './DockPromptOptions.vue';
import { FilePlus, GitPullRequestCreateArrow, ImagePlus, MessageSquare, PencilLine, RotateCcw, SquareTerminal, Wrench } from 'lucide-vue-next';
import PermissionDestinationPicker from './PermissionDestinationPicker.vue';
import HostBadge from './HostBadge.vue';
import { isShellTool, TOOL_EDIT, TOOL_FORGE_COMMENT, TOOL_FORGE_JOB_ACTION, TOOL_FORGE_OPEN_MERGE_REQUEST, TOOL_GENERATE_IMAGE, TOOL_WRITE, WRITE_TOOLS } from '@shared/tool-names';
import type { ControlFilePrompt, PermissionContent, PermissionFact, PermissionUpdate, PermissionUpdateDestination, PromptOwner } from '@shared/types/permissions';
import type { LocalizedText } from '@shared/localized-text';
import type { FilePatchOmitted } from '@shared/types/file-patch';
import { MAX_PROMPT_ANSWER_CHARS } from '@shared/types/constants';
import { buildFileDiff, fileChangeSource } from '@/utils/parseUnifiedDiff';
import { useDockPromptDigits } from '@/composables/useDockPrompt';
import { playAttention, useAttentionCard } from '@/composables/useAttention';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { useDockCardVisibility } from '@/composables/useDockCardVisibility';
import TrustedCheckingNote from './TrustedCheckingNote.vue';
import ControlFileReason from './ControlFileReason.vue';
import { useFolderRelativePath } from '@/composables/useFolderRelativePath';
import { useDiffStore } from '@/stores/useDiffStore';
import { useEditorStore } from '@/stores/useEditorStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useChatHost } from '@/composables/useChatHost';
import { renderText } from '@/composables/useLocalizedText';
import ForgeAvatar from './settings/forge/ForgeAvatar.vue';

const { t } = useI18n();
const displayPath = useFolderRelativePath();
const diffStore = useDiffStore();
const editorStore = useEditorStore();
const settingsStore = useSettingsStore();

const props = defineProps<{
  visible: boolean;
  toolUseId: string;
  toolName?: string | undefined;
  toolInput?: Record<string, unknown> | undefined;
  filePath?: string | undefined;
  prompt?: string | undefined;
  imageModel?: string | undefined;
  patch?: string | undefined;
  patchOmitted?: FilePatchOmitted | undefined;
  /** The host's editor holds unsaved changes to the file, which the diff of the file on disk leaves out. */
  unsavedChanges?: true | undefined;
  command?: string | undefined;
  owner?: PromptOwner | undefined;
  agentDescription?: string | undefined;
  queuePosition?: number | undefined;
  queueTotal?: number | undefined;
  suggestions?: PermissionUpdate[] | undefined;
  /** A tool's own words for the request (a forge write: core's `approvalOf`, `forge/tools/run.ts`); absent, the generic prompt shows its input. */
  title?: LocalizedText | undefined;
  subtitle?: LocalizedText | undefined;
  facts?: PermissionFact[] | undefined;
  content?: PermissionContent | undefined;
  alwaysAllowLabel?: LocalizedText | undefined;
  /** A write to an authority file: the card says why it asks and offers only Yes and No. */
  controlFile?: ControlFilePrompt | undefined;
}>();

const emit = defineEmits<{
  (e: 'approve', approved: boolean, options?: { acceptAll?: boolean; customMessage?: string; updatedPermissions?: PermissionUpdate[] }): void;
}>();

type OptionValue = 'yes' | 'yes-accept-all' | 'always-allow' | 'no' | 'always-deny';

const customMessage = ref('');
const selectedValue = ref<OptionValue>('yes');
const showDestinationPicker = ref(false);
const pendingSuggestion = ref<PermissionUpdate | null>(null);
const pendingBehavior = ref<'allow' | 'deny'>('allow');

const isShell = computed(() => isShellTool(props.toolName ?? ''));
const isGenerateImage = computed(() => props.toolName === TOOL_GENERATE_IMAGE);
// An image for a theme names no file: it goes into the theme and nothing is written in the project.
const isThemeImage = computed(() => isGenerateImage.value && !props.filePath);
const imageInput = (key: 'aspect_ratio' | 'size'): string | undefined => {
  const value = isGenerateImage.value ? props.toolInput?.[key] : undefined;
  return typeof value === 'string' ? value : undefined;
};
const imageAspectRatio = computed(() => imageInput('aspect_ratio'));
const imageSize = computed(() => imageInput('size'));
const isEditOrWrite = computed(() => props.toolName === TOOL_EDIT || props.toolName === TOOL_WRITE);
// An Edit or Write core titled (its path may reach a network host, so core read no file for a patch) shows core's card, not a diff.
const isFileChange = computed(() => isEditOrWrite.value && props.title === undefined);
// The card of the call this prompt approves reads the same source, so both show the same lines and numbers.
const diffSource = computed(() => (isFileChange.value
  ? fileChangeSource(
    { name: props.toolName ?? '', input: props.toolInput ?? {}, status: 'awaiting_approval' },
    {
      ...(props.patch !== undefined ? { patch: props.patch } : {}),
      ...(props.patchOmitted !== undefined ? { patchOmitted: props.patchOmitted } : {}),
    },
  )
  : null));
const isNewFile = computed(() => diffSource.value?.kind === 'newFile');
const unsavedNote = computed(() => isFileChange.value && props.unsavedChanges === true);
// Any tool without its own view, such as a Read an ask rule names, shows its name and input.
const isGeneric = computed(() => !isShell.value && !isGenerateImage.value && !isFileChange.value);

// Each forge write gets the icon of what it does.
const FORGE_WRITE_ICONS: Readonly<Record<string, Component>> = {
  [TOOL_FORGE_COMMENT]: MessageSquare,
  [TOOL_FORGE_JOB_ACTION]: RotateCcw,
  [TOOL_FORGE_OPEN_MERGE_REQUEST]: GitPullRequestCreateArrow,
};

const kindIcon = computed<Component>(() => {
  if (isShell.value) return SquareTerminal;
  if (isGenerateImage.value) return ImagePlus;
  if (isGeneric.value && !isEditOrWrite.value) return FORGE_WRITE_ICONS[props.toolName ?? ''] ?? Wrench;
  return isNewFile.value ? FilePlus : PencilLine;
});

// On a remote chat the title names its host as main's panel init does; the visible title shows it in its badge.
const host = useChatHost();
// Core's facts and content stand in for the generic prompt's raw input.
const hasDetail = computed(() => isGeneric.value && (props.facts !== undefined || props.content !== undefined));
const toolTitle = computed(() => (isGeneric.value && props.title ? renderText(props.title) : undefined));
const showAvatars = computed(() => settingsStore.forgeAccounts?.showAvatars ?? true);
const titleKey = computed(() => {
  const key = isShell.value ? 'runCommand' : isThemeImage.value ? 'generateThemeImage' : isGenerateImage.value ? 'generateImage' : isGeneric.value ? 'useTool' : isNewFile.value ? 'allowCreate' : 'allowEdit';
  if (host.value) return `permission.onHost.${key}`;
  return key === 'allowCreate' || key === 'allowEdit' ? `prompts.permission.${key}` : `permission.${key}`;
});
const heading = computed(() => {
  if (toolTitle.value === undefined) return t(titleKey.value, { tool: props.toolName, host: host.value?.name });
  return host.value ? t('permission.onHost.titled', { title: toolTitle.value, host: host.value.name }) : toolTitle.value;
});

const agentLine = computed(() => {
  const owner = props.owner;
  if (owner?.kind === 'team') {
    if (!owner.agentName || !owner.teamTitle) return null;
    const names = { agent: owner.agentName, team: owner.teamTitle };
    if (isShell.value) return t('permission.runCommandTeamAgent', names);
    if (isGeneric.value) return t('permission.useToolTeamAgent', { ...names, tool: props.toolName });
    if (isGenerateImage.value || isNewFile.value) return t('permission.createFileTeamAgent', names);
    return t('permission.editFileTeamAgent', names);
  }
  const agent = props.agentDescription;
  if (!agent) return null;
  if (isShell.value) return t('permission.runCommandAgent', { agent });
  if (isGeneric.value) return t('permission.useToolAgent', { agent, tool: props.toolName });
  if (isGenerateImage.value || isNewFile.value) return t('permission.createFileAgent', { agent });
  return t('permission.editFileAgent', { agent });
});

const lineDelta = computed(() => {
  if (!diffSource.value) return null;
  const diff = buildFileDiff(diffSource.value);
  if (diff.omitted) return null;
  const { added, removed } = diff.stats;
  if (isNewFile.value) return t('prompts.permission.newLines', { n: added }, added);
  return removed > 0
    ? t('prompts.permission.changedLines', { added, removed })
    : t('prompts.permission.addedLines', { n: added }, added);
});

// A generic tool's title already names it, so it has no subtitle.
function subtitleWith(path: string | undefined): string {
  if (isShell.value) return props.command ?? '';
  if (isGeneric.value) return '';
  return [path, lineDelta.value].filter(Boolean).join(' · ');
}

const subline = computed(() => subtitleWith(props.filePath === undefined ? undefined : displayPath(props.filePath)));
// The tooltip names the full path, so a relative label never hides where the write lands.
const sublineTitle = computed(() => subtitleWith(props.filePath));

const canOpenDiff = computed(() => diffSource.value !== null && props.filePath !== undefined);

// On desktop Open diff shows the Monaco proposal the host sent for this card.
function openDiff() {
  if (!props.filePath || !diffSource.value) return;
  if (props.controlFile) revealToolCard();
  if (settingsStore.hostCapabilities.monaco && editorStore.openProposal(props.toolUseId)) return;
  diffStore.expandDiff({
    filePath: props.filePath,
    tool: props.toolName === TOOL_WRITE ? 'Write' : 'Edit',
    source: diffSource.value,
  });
}

// The transcript card of the call this prompt approves, when its row is rendered (ToolCallCard's data-tool-call-id).
function revealToolCard() {
  const card = document.querySelector<HTMLElement>(`[data-tool-call-id="${CSS.escape(props.toolUseId)}"]`);
  if (!card) return;
  card.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  playAttention(card);
}

const reasonId = useId();
const controlFileKind = computed(() => {
  const file = props.controlFile;
  if (!file) return null;
  const kind = t(`permission.controlFile.kinds.${file.kind}`);
  return isShell.value ? t('permission.controlFile.kindWithPath', { kind, path: displayPath(file.path) }) : kind;
});

const suggestionLabel = computed(() => {
  if (props.controlFile || !props.suggestions?.length) return null;
  const first = props.suggestions.find(s => s.type === 'addRules' && s.behavior === 'allow');
  if (!first || first.type !== 'addRules' || !first.rules[0]) return null;
  const rule = first.rules[0];
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName;
});

// Switches the whole chat to acceptEdits, which auto-approves exactly WRITE_TOOLS and changes something only from default; a
// titled write's path may reach a network host, which acceptEdits still asks for.
const offersAcceptAllEdits = computed(() => WRITE_TOOLS.has(props.toolName ?? '')
  && props.title === undefined
  && props.controlFile === undefined
  && settingsStore.currentSettings.permissionMode === 'default');

const options = computed(() => {
  // `extraKey` is the aria-keyshortcuts name of the visible hint; the digit and hint stay out of the accessible name.
  const list: Array<{ value: OptionValue; label: string; hint?: string; extraKey?: string }> = [
    { value: 'yes', label: t('permission.options.yes'), hint: t('prompts.keys.enter'), extraKey: 'Enter' },
  ];
  if (offersAcceptAllEdits.value) list.push({ value: 'yes-accept-all', label: t('prompts.permission.yesAcceptAll') });
  // A tool that names its rule in words offers only that allow rule (Yes, don't ask again, No).
  const scopedLabel = props.alwaysAllowLabel ? renderText(props.alwaysAllowLabel) : undefined;
  if (suggestionLabel.value) list.push({ value: 'always-allow', label: scopedLabel ?? t('permission.options.alwaysAllow', { pattern: suggestionLabel.value }) });
  list.push({ value: 'no', label: t('permission.options.no'), hint: t('prompts.keys.esc'), extraKey: 'Escape' });
  if (suggestionLabel.value && scopedLabel === undefined) list.push({ value: 'always-deny', label: t('permission.options.alwaysDeny', { pattern: suggestionLabel.value }) });
  return list.map((option, index) => {
    const key = String(index + 1);
    return { ...option, key, shortcuts: option.extraKey ? `${key} ${option.extraKey}` : key };
  });
});

// A request is answered once: the page shows the next request only after its flush, and a press before that is not for it.
let answeredRequest: string | undefined;
function approve(approved: boolean, options?: { acceptAll?: boolean; customMessage?: string; updatedPermissions?: PermissionUpdate[] }): void {
  if (answeredRequest === props.toolUseId) return;
  answeredRequest = props.toolUseId;
  if (options === undefined) emit('approve', approved);
  else emit('approve', approved, options);
}

function handleSelect(value: OptionValue) {
  switch (value) {
    case 'yes':
      approve(true);
      resetState();
      break;
    case 'yes-accept-all':
      approve(true, { acceptAll: true });
      resetState();
      break;
    case 'always-allow':
    case 'always-deny': {
      const suggestion = props.suggestions?.find(s => s.type === 'addRules' && s.behavior === 'allow');
      if (suggestion) {
        pendingSuggestion.value = JSON.parse(JSON.stringify(suggestion));
        pendingBehavior.value = value === 'always-allow' ? 'allow' : 'deny';
        showDestinationPicker.value = true;
      }
      break;
    }
    case 'no':
      approve(false);
      resetState();
      break;
  }
}

function handleCustomSubmit() {
  const message = customMessage.value.trim();
  if (!message) return;
  approve(false, { customMessage: message });
  resetState();
}

function resetState() {
  customMessage.value = '';
  selectedValue.value = 'yes';
  showDestinationPicker.value = false;
  pendingSuggestion.value = null;
  pendingBehavior.value = 'allow';
}

function handleDestinationSelect(destination: PermissionUpdateDestination) {
  if (pendingSuggestion.value && pendingSuggestion.value.type === 'addRules') {
    const updatedSuggestion: PermissionUpdate = {
      ...pendingSuggestion.value,
      behavior: pendingBehavior.value,
      destination,
    };
    approve(pendingBehavior.value === 'allow', { updatedPermissions: [updatedSuggestion] });
  }
  resetState();
}

function handleDestinationCancel() {
  showDestinationPicker.value = false;
  pendingSuggestion.value = null;
}

const cardRef = ref<HTMLElement | null>(null);
useAttentionCard('approval', cardRef);
const { isVisible, explain, refuse } = useDockCardVisibility(cardRef);

useDockPromptDigits(cardRef, (digit) => {
  const option = showDestinationPicker.value ? undefined : options.value[digit - 1];
  if (!option) return false;
  handleSelect(option.value);
  return true;
}, refuse);

function focusOptions() {
  cardRef.value?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
}

watch(() => props.toolUseId, resetState);
</script>

<template>
  <div
    v-if="visible"
    class="d-dock-shadow rounded-14"
    :class="controlFile && 'd-leave-tuck'"
    data-trusted
  >
    <!-- One bounded element that scrolls inside itself under its answers, so the whole card always fits the page. -->
    <!-- Keyed by the request: the next request is a new element, which starts held (useTrustedVisibility). -->
    <section
      ref="cardRef"
      :key="toolUseId"
      class="max-h-[70dvh] overflow-x-hidden overflow-y-auto rounded-14 border border-[color-mix(in_srgb,var(--d-warning-fill)_45%,transparent)] bg-(--d-card) text-(--d-text) [--attention-ring:var(--d-warning-fill)]"
      role="region"
      :aria-label="t('permission.ariaLabel')"
      data-dock-prompt
      data-trusted
      data-testid="permission-card"
    >
      <header class="flex items-center gap-2.5 border-b border-(--d-border) bg-linear-to-b from-[color-mix(in_srgb,var(--d-warning-fill)_10%,transparent)] to-transparent px-3 py-2">
        <span
          class="d-ring [--tone:var(--d-warning-fill)] flex size-6.5 flex-none items-center justify-center rounded-8 bg-[color-mix(in_srgb,var(--d-warning-fill)_16%,transparent)] text-(--d-warning)"
          aria-hidden="true"
        >
          <component
            :is="kindIcon"
            class="size-3.5"
          />
        </span>
        <div class="min-w-0 flex-1">
          <div
            class="font-semibold"
            data-testid="permission-title"
          >
            <i18n-t
              v-if="host && toolTitle !== undefined"
              keypath="permission.onHost.titled"
              tag="span"
              class="inline-flex flex-wrap items-center gap-x-1.5"
              scope="global"
            >
              <template #host>
                <HostBadge
                  :name="host.name"
                  :color="host.color"
                />
              </template>
              <template #title>
                {{ toolTitle }}
              </template>
            </i18n-t>
            <i18n-t
              v-else-if="host"
              :keypath="titleKey"
              tag="span"
              class="inline-flex flex-wrap items-center gap-x-1.5"
              scope="global"
            >
              <template #host>
                <HostBadge
                  :name="host.name"
                  :color="host.color"
                />
              </template>
              <template #tool>
                {{ toolName }}
              </template>
            </i18n-t>
            <template v-else>
              {{ heading }}
            </template>
          </div>
          <div
            v-if="isGeneric && props.subtitle"
            class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-(--d-muted)"
            data-testid="permission-subtitle"
          >
            <span class="font-mono text-(--d-text)">{{ toolName }}</span>
            <span class="sr-only">, </span>
            <span
              class="text-(--d-faint)"
              aria-hidden="true"
            >·</span>
            <span>{{ renderText(props.subtitle) }}</span>
          </div>
          <div
            v-else-if="subline"
            class="truncate font-mono text-xs text-(--d-muted)"
            :title="sublineTitle"
            data-testid="permission-subtitle"
          >
            {{ subline }}
          </div>
        </div>
        <span
          v-if="queueTotal && queueTotal > 1"
          class="flex-none rounded-full border border-(--d-border2) px-2 text-11/5 text-(--d-muted)"
        >
          {{ t('permission.queuePosition', { position: queuePosition, total: queueTotal }) }}
        </span>
        <button
          v-if="canOpenDiff"
          type="button"
          class="flex-none rounded-6 px-1 text-xs whitespace-nowrap text-(--d-accent) hover:underline focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"
          data-view-only
          data-testid="permission-open-diff"
          @click="openDiff"
        >
          {{ t('prompts.permission.openDiff') }}
        </button>
      </header>

      <div
        v-if="agentLine || unsavedNote || isShell || isGeneric || isGenerateImage || controlFile"
        class="space-y-2 px-3 pt-2.5 text-12.5"
      >
        <ControlFileReason
          v-if="controlFile && !isShell"
          :id="reasonId"
          :kind="controlFileKind ?? ''"
          :reason="controlFile.reason"
        />
        <div
          v-if="agentLine"
          class="text-(--d-muted)"
        >
          {{ agentLine }}
        </div>
        <div
          v-if="unsavedNote"
          class="text-(--d-muted)"
          data-testid="permission-unsaved-changes"
        >
          {{ t('prompts.permission.unsavedChanges') }}
        </div>
        <template v-if="isShell">
          <div
            class="max-h-40 overflow-y-auto rounded-8 border border-(--d-border) bg-(--d-code) px-2.5 py-2 font-mono text-xs break-all whitespace-pre-wrap"
            data-testid="permission-command"
          >
            {{ command }}
          </div>
          <ControlFileReason
            v-if="controlFile"
            :id="reasonId"
            :kind="controlFileKind ?? ''"
            :reason="controlFile.reason"
            :path-title="controlFile.path"
          />
        </template>
        <template v-else-if="hasDetail">
          <dl
            v-if="facts?.length"
            class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs"
            role="group"
            :aria-label="t('permission.factsLabel')"
            data-testid="permission-facts"
          >
            <template
              v-for="(fact, index) in facts"
              :key="index"
            >
              <dt class="text-(--d-faint-text)">
                {{ renderText(fact.label) }}
              </dt>
              <dd class="m-0 flex min-w-0 flex-wrap items-center gap-x-1.5 font-mono wrap-anywhere">
                <ForgeAvatar
                  v-if="fact.avatar !== undefined"
                  :login="fact.value"
                  :avatar-key="showAvatars ? fact.avatar.key : undefined"
                  size="chip"
                />
                <span
                  dir="ltr"
                  class="whitespace-pre-wrap"
                >{{ fact.value }}</span>
                <span
                  v-if="fact.detail !== undefined"
                  class="font-sans text-(--d-faint-text)"
                ><span class="sr-only">, </span><span aria-hidden="true">· </span>{{ fact.detail }}</span>
                <span
                  v-if="fact.note !== undefined"
                  class="font-sans text-(--d-faint-text)"
                ><span class="sr-only">, </span><span aria-hidden="true">· </span>{{ renderText(fact.note) }}</span>
              </dd>
            </template>
          </dl>
          <div
            v-if="content"
            class="max-h-40 overflow-y-auto rounded-8 border border-(--d-border) bg-(--d-code) px-2.5 py-2 text-xs wrap-break-word whitespace-pre-wrap focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"
            role="region"
            tabindex="0"
            :aria-label="renderText(content.label)"
            data-testid="permission-content"
            v-text="content.text"
          />
        </template>
        <div
          v-else-if="isGeneric"
          class="max-h-40 overflow-y-auto rounded-8 border border-(--d-border) bg-(--d-code) px-2.5 py-2 font-mono text-xs break-all whitespace-pre-wrap focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"
          role="region"
          tabindex="0"
          :aria-label="heading"
          data-testid="tool-permission-input"
          v-text="JSON.stringify(toolInput ?? {}, null, 2)"
        />
        <template v-else-if="isGenerateImage">
          <div
            v-if="isThemeImage"
            class="text-xs text-(--d-muted)"
            data-testid="image-permission-theme"
          >
            {{ t('permission.imageForTheme') }}
          </div>
          <div
            v-else
            class="rounded-8 border border-(--d-border) bg-(--d-code) px-2.5 py-2 font-mono text-xs break-all whitespace-pre-wrap"
            data-testid="image-permission-path"
          >
            {{ filePath }}
          </div>
          <div class="text-xs text-(--d-muted)">
            {{ t('permission.imagePrompt') }}
          </div>
          <div
            class="max-h-40 overflow-y-auto rounded-8 border border-(--d-border) bg-(--d-code) px-2.5 py-2 text-xs wrap-break-word whitespace-pre-wrap focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"
            role="region"
            tabindex="0"
            :aria-label="t('permission.imagePrompt')"
            data-testid="image-permission-prompt"
          >
            {{ prompt }}
          </div>
          <div
            class="text-xs text-(--d-muted)"
            data-testid="image-permission-model"
          >
            {{ t('permission.imageModel') }} <span class="font-mono break-all text-(--d-text)">{{ imageModel }}</span>
          </div>
          <div
            v-if="imageAspectRatio"
            class="text-xs text-(--d-muted)"
            data-testid="image-permission-aspect-ratio"
          >
            {{ t('permission.imageAspectRatio') }} <span class="font-mono text-(--d-text)">{{ imageAspectRatio }}</span>
          </div>
          <div
            v-if="imageSize"
            class="text-xs text-(--d-muted)"
            data-testid="image-permission-size"
          >
            {{ t('permission.imageSize') }} <span class="font-mono text-(--d-text)">{{ imageSize }}</span>
          </div>
          <div
            class="text-xs text-(--d-muted)"
            data-testid="image-permission-billing"
          >
            {{ t('permission.imageBilled') }}
          </div>
        </template>
      </div>

      <div class="sticky bottom-0 bg-(--d-card) px-1.5 pt-1 pb-1.5">
        <TrustedCheckingNote
          overlay
          class="bottom-0"
          :shown="explain"
          :text="t('trusted.checkingVisible')"
        />
        <ListboxRoot
          v-model="selectedValue"
          class="group/list flex flex-col"
          orientation="vertical"
          data-testid="permission-options"
          @keydown.esc.prevent.stop="handleSelect('no')"
        >
          <DockPromptOptions
            :aria-label="heading"
            :aria-describedby="controlFile ? reasonId : undefined"
            :aria-disabled="!isVisible || undefined"
          >
            <ListboxItem
              v-for="option in options"
              :key="option.value"
              :value="option.value"
              class="group flex items-center gap-2.5 rounded-9 px-2.5 py-1.25 transition-colors focus-visible:outline-hidden data-highlighted:bg-(--d-accent-soft) data-highlighted:text-(--d-accent-text) data-[state=checked]:bg-(--d-accent-soft) data-[state=checked]:text-(--d-accent-text) group-hover/list:data-[state=checked]:not-data-highlighted:bg-transparent group-hover/list:data-[state=checked]:not-data-highlighted:text-(--d-text)"
              :aria-keyshortcuts="option.shortcuts"
              :data-testid="`permission-option-${option.value}`"
              @select="handleSelect(option.value)"
            >
              <span
                class="flex size-5 flex-none items-center justify-center rounded-6 border border-(--d-border2) font-mono text-11 group-data-highlighted:border-(--d-accent-fill) group-data-[state=checked]:border-(--d-accent-fill)"
                aria-hidden="true"
              >{{ option.key }}</span>
              <span class="min-w-0 flex-1 truncate font-medium">{{ option.label }}</span>
              <!-- Enter and Esc answer only while the options hold focus, so their hints show only then. -->
              <span
                v-if="option.hint"
                class="invisible flex-none text-11 text-(--d-faint) group-focus-within/list:visible group-data-highlighted:text-(--d-faint-text) group-data-[state=checked]:text-(--d-faint-text)"
                aria-hidden="true"
              >{{ option.hint }}</span>
            </ListboxItem>
          </DockPromptOptions>
        </ListboxRoot>

        <label class="mx-1 mt-0.75 mb-0.5 flex h-7.5 items-center gap-2 rounded-9 border border-(--d-border) bg-(--d-input) px-2.5 focus-within:border-(--d-accent-fill)">
          <MessageSquare
            class="size-3.25 flex-none text-(--d-faint)"
            aria-hidden="true"
          />
          <span class="sr-only">{{ t('permission.options.customMessage') }}</span>
          <input
            v-model="customMessage"
            type="text"
            class="min-w-0 flex-1 border-0 bg-transparent text-12.5 text-(--d-text) focus-visible:outline-hidden placeholder:text-(--d-faint)"
            :placeholder="t('prompts.permission.feedbackPlaceholder')"
            :maxlength="MAX_PROMPT_ANSWER_CHARS"
            data-testid="permission-feedback"
            @keydown.enter.prevent="handleCustomSubmit"
            @keydown.esc.stop="focusOptions"
          >
        </label>
      </div>

      <PermissionDestinationPicker
        :open="showDestinationPicker"
        :pattern="suggestionLabel ?? ''"
        :behavior="pendingBehavior"
        @select="handleDestinationSelect"
        @cancel="handleDestinationCancel"
      />
    </section>
  </div>
</template>
