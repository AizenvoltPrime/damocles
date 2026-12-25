<script setup lang="ts">
import { ref, shallowRef, computed, watch, onMounted, onUnmounted, nextTick, useId, type Component } from "vue";
import { toast } from "vue-sonner";
import { storeToRefs } from "pinia";
import { useI18n } from "vue-i18n";
import type { PermissionMode } from "@shared/types/settings";
import type { UserContentBlock, UserImageOrigin } from "@shared/types/content";
import type { DesignPreviewImage } from "@shared/types/design";
import { ArrowUp, AtSign, CheckCheck, CircleAlert, ClipboardList, Code, Eye, LoaderCircle, Lock, LockOpen, Mic, Palette, Paperclip, Pencil } from "lucide-vue-next";
import { FILE_DRAG_MIME, parseFileDragPayload } from "@shared/file-drag";
import { usePromptHistory } from "@/composables/usePromptHistory";
import { useAtMentionAutocomplete } from "@/composables/useAtMentionAutocomplete";
import { useSlashCommandAutocomplete } from "@/composables/useSlashCommandAutocomplete";
import { imageFromBlock, useImageAttachments, type ImageAttachment } from "@/composables/useImageAttachments";
import { useElementAttachments, elementAttachmentBus } from "@/composables/useElementAttachments";
import { useComposerDraft } from "@/composables/useComposerDraft";
import { takeCapturedImages } from "@/composables/capturedImageQueue";
import { useVoiceInput } from "@/composables/useVoiceInput";
import { usePlatformBridge } from "@/composables/usePlatformBridge";
import { DOCK_PROMPT_SELECTOR, PROMPT_QUEUE_SELECTOR } from "@/composables/useDockPrompt";
import { useUIStore } from "@/stores/useUIStore";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { useVoiceJarvisStore } from "@/stores/useVoiceJarvisStore";
import type { CpuFallbackReason } from "@/stores/useVoiceJarvisStore";
import { useStreamingStore } from "@/stores/useStreamingStore";
import { useDesignStore } from "@/stores/useDesignStore";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MAX_PENDING_TERMINAL_ATTACHMENTS } from "@shared/types/chat-attachment";
import { parseSteerCommand, type SteerRequest } from "@/utils/steer-command";
import { visibleRect } from "@/utils/visible-rect";
import AtMentionPopup from "./AtMentionPopup.vue";
import SlashCommandPopup from "./SlashCommandPopup.vue";
import ImageThumbnailStrip from "./ImageThumbnailStrip.vue";
import ElementAttachmentStrip from "./ElementAttachmentStrip.vue";
import TerminalAttachmentStrip from "./TerminalAttachmentStrip.vue";
import ModelEffortPopover from "./composer/ModelEffortPopover.vue";
import RestoreNotice from "./composer/RestoreNotice.vue";
import { refusalHeading, refusalNews, type RefusalNews } from "./composer/restore-notice";
import HostBadge from "./HostBadge.vue";
import { useChatHost } from "@/composables/useChatHost";
import { useYoloRefusal } from "@/composables/useYoloRefusal";
import { useLocalizedText } from "@/composables/useLocalizedText";

const { t } = useI18n();
const { rt } = useLocalizedText();
const uiStore = useUIStore();
const settingsStore = useSettingsStore();
const streamingStore = useStreamingStore();
const designStore = useDesignStore();

const props = defineProps<{
  isProcessing: boolean;
  permissionMode: PermissionMode;
  dangerouslySkipPermissions: boolean;
  settingsOpen?: boolean;
  // why sending is refused now (a finish action runs on the chat's worktree); the draft stays in the box
  sendBlocked?: string | undefined;
}>();

const emit = defineEmits<{
  send: [content: string | UserContentBlock[], includeIdeContext: boolean, terminalAttachmentIds: string[]];
  queue: [content: string | UserContentBlock[]];
  steer: [steer: SteerRequest, requestId: string];
  cancel: [];
  changeMode: [mode: PermissionMode];
  toggleDangerouslySkipPermissions: [];
}>();

const inputText = ref("");
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const cardRef = ref<HTMLDivElement | null>(null);

const {
  isOpen: atMentionOpen,
  query: atMentionQuery,
  selectedIndex: atMentionSelectedIndex,
  filteredItems: atMentionItems,
  isLoading: atMentionLoading,
  checkAndUpdateMention,
  startMention,
  handleKeyDown: handleAtMentionKeyDown,
  selectItem: selectAtMentionItem,
  close: closeAtMention,
} = useAtMentionAutocomplete(inputText, textareaRef);

const {
  isOpen: slashCommandOpen,
  query: slashCommandQuery,
  selectedIndex: slashCommandSelectedIndex,
  filteredCommands: slashCommandCommands,
  isLoading: slashCommandLoading,
  inactiveReason: slashCommandInactiveReason,
  mode: slashCommandMode,
  agents: slashCommandAgents,
  agentsLoading: slashCommandAgentsLoading,
  checkAndUpdateSlashCommand,
  handleKeyDown: handleSlashCommandKeyDown,
  selectItem: selectSlashCommandItem,
  close: closeSlashCommand,
} = useSlashCommandAutocomplete(inputText, textareaRef);

const {
  attachments: imageAttachments,
  hasAttachments: hasImageAttachments,
  addFromFile: addImageFromFile,
  addFromClipboard: addImageFromClipboard,
  addFromBlock: addImageFromBlock,
  addCaptured: addCapturedImageAttachment,
  remove: removeImage,
  clear: clearImages,
  toContentBlocks: imagesToContentBlocks,
  toDraftImages,
} = useImageAttachments();

const {
  attachments: elementAttachments,
  hasAttachments: hasElementAttachments,
  add: addElement,
  remove: removeElement,
  clear: clearElements,
  toContentBlocks: elementsToContentBlocks,
} = useElementAttachments();

// Main keeps the text, images and picks as the conversation's draft; the box takes no input until it has read it.
const draft = useComposerDraft({
  text: inputText,
  images: imageAttachments,
  elements: elementAttachments,
  draftImages: toDraftImages,
  decodeImage: imageFromBlock,
  addElement,
});
// Core holds the cap of pending attachments, so a Retry or Re-attach is refused until one is removed.
const attachmentsFull = computed(() => uiStore.terminalAttachments.length >= MAX_PENDING_TERMINAL_ATTACHMENTS);
// The status region says the restore notice's heading as it appears and core's reason for a refused Retry or Re-attach, never the
// notice itself, whose controls a live region would read again on every change.
const restoreNews = shallowRef<RefusalNews | undefined>();
watch(() => uiStore.restoreRefusals, (after, before) => {
  restoreNews.value = refusalNews(before, after);
});
const restoreAnnouncement = computed(() => {
  const news = restoreNews.value;
  if (news === undefined) return "";
  return "appeared" in news ? refusalHeading(news.appeared, t).heading : rt(news.refused);
});

const {
  status: voiceStatus,
  startRecording,
  setRecording: voiceSetRecording,
  stopRecording,
  cancelRecording,
  setDone: voiceSetDone,
  setError: voiceSetError,
} = useVoiceInput();

const { postMessage } = usePlatformBridge();

// Files dragged from the desktop sidebar or an editor tab: the composer shows a drop target, and core resolves each file into
// the same mention an @ pick inserts (insertMention). Counting enters and leaves keeps the target up over child elements.
const fileDropDepth = ref(0);
const fileDropping = computed(() => fileDropDepth.value > 0);
const carriesFile = (event: DragEvent): boolean =>
  settingsStore.hostCapabilities.fileMentionDrop && (event.dataTransfer?.types.includes(FILE_DRAG_MIME) ?? false);

function onFileDragEnter(event: DragEvent): void {
  if (!carriesFile(event)) return;
  event.preventDefault();
  fileDropDepth.value++;
}

function onFileDragOver(event: DragEvent): void {
  if (!carriesFile(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
}

function onFileDragLeave(event: DragEvent): void {
  if (!carriesFile(event)) return;
  fileDropDepth.value = Math.max(0, fileDropDepth.value - 1);
}

function onFileDrop(event: DragEvent): void {
  fileDropDepth.value = 0;
  if (!carriesFile(event)) return;
  event.preventDefault();
  const payload = parseFileDragPayload(event.dataTransfer?.getData(FILE_DRAG_MIME));
  // One message for the whole drop: core handles messages concurrently, so one per file could mention them out of order.
  if (payload) postMessage({ type: "mentionDropped", projectKey: payload.projectKey, relativePaths: [...payload.relativePaths] });
}

const voiceJarvisStore = useVoiceJarvisStore();
const {
  state: jarvisState,
  muted: jarvisMuted,
  errorMessage: jarvisErrorMessage,
  cpuFallbackReason: jarvisCpuFallbackReason,
} = storeToRefs(voiceJarvisStore);

const isWakeMode = computed(() => settingsStore.voiceConfig.mode === "wake-word");

const CPU_FALLBACK_KEYS: Record<CpuFallbackReason, string> = {
  "no-cuda": "chatInput.voice.wake.cpuFallback.noCuda",
  "low-vram": "chatInput.voice.wake.cpuFallback.lowVram",
  "user-pref": "chatInput.voice.wake.cpuFallback.userPref",
  "cuda-oom-fallback": "chatInput.voice.wake.cpuFallback.cudaOomFallback",
  "tts-unloaded": "chatInput.voice.wake.cpuFallback.ttsUnloaded",
};

function handleVoiceToggle() {
  if (isWakeMode.value) {
    if (voiceMicDisabled.value) return;
    const next = !jarvisMuted.value;
    voiceJarvisStore.setMuted(next);
    postMessage({ type: "voiceStreamMute", muted: next });
    return;
  }
  if (voiceStatus.value === "idle") {
    startRecording();
  } else if (voiceStatus.value === "recording") {
    stopRecording();
  } else if (voiceStatus.value === "error") {
    cancelRecording();
  }
}

function appendTranscription(text: string) {
  const current = inputText.value;
  inputText.value = current ? current + " " + text : text;
  nextTick(() => {
    textareaRef.value?.focus();
  });
}

const voiceTooltip = computed(() => {
  if (isWakeMode.value) {
    if (jarvisState.value === "off") return t("chatInput.voice.wake.off");
    if (jarvisState.value === "loading") return t("chatInput.voice.wake.loading");
    if (jarvisState.value === "error") return jarvisErrorMessage.value ? rt(jarvisErrorMessage.value) : t("voiceToast.sidecarError");
    if (jarvisMuted.value || jarvisState.value === "muted") return t("chatInput.voice.wake.unmute");
    if (jarvisState.value === "recording") return t("chatInput.voice.wake.recording");
    if (jarvisState.value === "cpu-fallback") {
      const reason = jarvisCpuFallbackReason.value;
      return reason !== null ? t(CPU_FALLBACK_KEYS[reason]) : t("chatInput.voice.wake.cpu");
    }
    return t("chatInput.voice.wake.listening");
  }
  if (!settingsStore.voiceHasApiKey) return t("chatInput.voice.noApiKey");
  if (voiceStatus.value === "starting") return t("chatInput.voice.starting");
  if (voiceStatus.value === "recording") return t("chatInput.voice.stopRecording");
  if (voiceStatus.value === "transcribing") return t("chatInput.voice.transcribing");
  return t("chatInput.voice.startRecording");
});

const voiceMicDisabled = computed(() => {
  if (isWakeMode.value) {
    return jarvisState.value === "off"
      || jarvisState.value === "loading"
      || jarvisState.value === "error";
  }
  return !settingsStore.voiceHasApiKey
    || voiceStatus.value === "transcribing"
    || voiceStatus.value === "starting";
});

const micButtonClass = computed(() => {
  if (isWakeMode.value) {
    if (jarvisState.value === "error") return "text-(--d-danger)";
    if (jarvisState.value === "off") return "opacity-50";
    if (jarvisMuted.value || jarvisState.value === "muted") return "opacity-60";
    if (jarvisState.value === "recording") return "d-ring [--tone:var(--d-danger-fill)] text-(--d-danger) bg-[color-mix(in_srgb,var(--d-danger-fill)_14%,transparent)]";
    if (jarvisState.value === "cpu-fallback") return "text-(--d-warning)";
    if (jarvisState.value === "loading") return "";
    return "text-(--d-success)";
  }
  if (voiceStatus.value === "recording") return "d-ring [--tone:var(--d-danger-fill)] text-(--d-danger) bg-[color-mix(in_srgb,var(--d-danger-fill)_14%,transparent)]";
  if (voiceStatus.value === "error") return "text-(--d-warning)";
  return "";
});

const micShowsSpinner = computed(() => {
  if (isWakeMode.value) return jarvisState.value === "loading";
  return voiceStatus.value === "transcribing" || voiceStatus.value === "starting";
});

function isCursorAtStart(textarea: HTMLTextAreaElement): boolean {
  return textarea.selectionStart === 0;
}

function isCursorAtEnd(textarea: HTMLTextAreaElement): boolean {
  return textarea.selectionStart === textarea.value.length;
}

const {
  isNavigating,
  currentEntry,
  shouldRestoreOriginal,
  navigateUp,
  navigateDown,
  reset: resetHistory,
  captureOriginal,
  getOriginalInput,
  clearRestoreFlag,
  addEntry,
} = usePromptHistory();

watch(currentEntry, (entry) => {
  if (entry !== null) {
    inputText.value = entry;
  } else if (shouldRestoreOriginal.value) {
    inputText.value = getOriginalInput();
    clearRestoreFlag();
  }
});

function focus() {
  textareaRef.value?.focus();
}

function setInput(value: string) {
  inputText.value = value;
  nextTick(() => {
    textareaRef.value?.focus();
  });
}

/** Puts `prefix` before the draft with the caret still on the same text; a draft that already starts with it is left alone. */
function prependInput(prefix: string) {
  const textarea = textareaRef.value;
  const shift = inputText.value.startsWith(prefix) ? 0 : prefix.length;
  const start = (textarea?.selectionStart ?? 0) + shift;
  const end = (textarea?.selectionEnd ?? 0) + shift;
  if (shift) inputText.value = prefix + inputText.value;
  nextTick(() => {
    textarea?.focus();
    textarea?.setSelectionRange(start, end);
  });
}

const heldSteerDrafts = new Map<string, { text: string; images: ImageAttachment[] }>();

function holdSteerDraft(): string {
  const requestId = `steer-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  heldSteerDrafts.set(requestId, { text: inputText.value, images: [...imageAttachments.value] });
  return requestId;
}

function settleSteer(requestId: string, delivered: boolean): void {
  const draft = heldSteerDrafts.get(requestId);
  heldSteerDrafts.delete(requestId);
  if (!draft || delivered || canSend.value) return;
  inputText.value = draft.text;
  imageAttachments.value = draft.images;
}

/**
 * Put an unsent queued message back after whatever the box already holds, so nothing typed since is lost. Its text and images land
 * in one step, so a resume right after keeps both in the draft of the conversation they were typed for.
 */
function restoreQueued(blocks: readonly UserContentBlock[]): void {
  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");
  if (text) inputText.value = inputText.value ? `${inputText.value}\n\n${text}` : text;
  for (const block of blocks) if (block.type === "image") addImageFromBlock(block);
  nextTick(() => {
    textareaRef.value?.focus();
  });
}

/** Puts `text` in the box, the whole text when it is empty, else on a new line after the draft; the caret ends after it. */
function appendPrompt(text: string): void {
  const draft = inputText.value;
  inputText.value = draft === "" ? text : `${draft}${draft.endsWith("\n") ? "" : "\n"}${text}`;
  nextTick(() => {
    const textarea = textareaRef.value;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.scrollTop = textarea.scrollHeight;
  });
}

function addCapturedImage(image: DesignPreviewImage, origin: UserImageOrigin): void {
  const result = addCapturedImageAttachment(image, origin);
  if (result.error) toast.error(result.error);
  else focus();
}

// No text and nothing attached: the composer as it mounts, whose height the resume placeholder takes.
const isEmpty = computed(() => inputText.value === "" && !hasImageAttachments.value && !hasElementAttachments.value);

defineExpose({ focus, setInput, prependInput, submit: handleSend, sendPrompt, appendTranscription, voiceSetRecording, voiceSetDone, voiceSetError, settleSteer, restoreQueued, appendPrompt, addCapturedImage, isEmpty });

// One composer per page, so fixed ids tie the textarea to whichever autocomplete list is open.
const MENTION_LIST_ID = "composer-mentions";
const COMMAND_LIST_ID = "composer-commands";
const autocompleteListId = computed(() => (slashCommandOpen.value ? COMMAND_LIST_ID : atMentionOpen.value ? MENTION_LIST_ID : undefined));
const activeOptionId = computed(() => {
  if (slashCommandOpen.value) {
    const count = slashCommandMode.value === "agent" ? slashCommandAgents.value.length : slashCommandCommands.value.length;
    return slashCommandSelectedIndex.value < count ? `${COMMAND_LIST_ID}-${slashCommandSelectedIndex.value}` : undefined;
  }
  if (atMentionOpen.value) return atMentionSelectedIndex.value < atMentionItems.value.length ? `${MENTION_LIST_ID}-${atMentionSelectedIndex.value}` : undefined;
  return undefined;
});

const canSend = computed(() => inputText.value.trim().length > 0 || hasImageAttachments.value || hasElementAttachments.value);

const modeConfig = computed<Record<PermissionMode, { icon: Component; label: string; color: string }>>(() => ({
  default: { icon: Pencil, label: t("chatInput.permissionModes.default.label"), color: "text-(--d-muted)" },
  acceptEdits: { icon: CheckCheck, label: t("chatInput.permissionModes.acceptEdits.label"), color: "text-(--d-success) hover:text-(--d-success-text)" },
  plan: { icon: ClipboardList, label: t("chatInput.permissionModes.plan.label"), color: "text-(--d-info) hover:text-(--d-info-text)" },
}));

const modeOrder = computed<PermissionMode[]>(() => ["default", "acceptEdits", "plan"]);

const currentModeConfig = computed(() => modeConfig.value[props.permissionMode]);
const modeIndex = computed(() => Math.max(0, modeOrder.value.indexOf(props.permissionMode)));

// A design chat's mode is fixed at default (PD-25): its chip names Design and never cycles.
const designChat = computed(() => designStore.design !== null);
const designModeHintId = useId();

function cycleMode() {
  if (designChat.value) return;
  const order = modeOrder.value;
  const currentIndex = order.indexOf(props.permissionMode);
  const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % order.length;
  const nextMode = order[nextIndex];
  if (nextMode) emit("changeMode", nextMode);
}

function toggleDangerouslySkipPermissions() {
  emit("toggleDangerouslySkipPermissions");
}

const chatHost = useChatHost();
// core refused YOLO (a remote host's policy); the composer says so calmly, naming the host as this computer names it
const yoloRefused = useYoloRefusal();
// A host whose policy refuses YOLO hides it, except while it is on, so it can always be turned off, and except on a desktop
// remote chat of a host main may ask about, which shows it locked: a click asks this computer to allow YOLO there, then turns it on.
const yoloAllowed = computed(() => settingsStore.hostCapabilities.bypassPermissions !== false || props.dangerouslySkipPermissions);
const yoloLocked = computed(() => !yoloAllowed.value && chatHost.value?.canAllowYolo === true);
const yoloLockedId = useId();
const askingYolo = ref(false);

async function onYoloClick(event: MouseEvent): Promise<void> {
  if (askingYolo.value) return;
  if (!yoloLocked.value) {
    toggleDangerouslySkipPermissions();
    return;
  }
  const bridge = window.damoclesBridge;
  if (!bridge || !(event.currentTarget instanceof Element)) return;
  const anchor = visibleRect(event.currentTarget.getBoundingClientRect());
  askingYolo.value = true;
  try {
    // main answers once the host's new policy is on its way to core, ahead of this toggle on the same channel
    if ((await bridge.allowYolo(anchor)) && !props.dangerouslySkipPermissions) toggleDangerouslySkipPermissions();
  } catch (error) {
    // main has told the user about a failure and logged a refusal; YOLO stays off
    console.warn("[composer] allowYolo failed:", error);
  } finally {
    askingYolo.value = false;
  }
}

const ideContextLabel = computed(() => {
  const ctx = uiStore.ideContext;
  if (!ctx) return t("common.noFile");
  if (ctx.type === "selection" && ctx.lineCount) {
    return t("chatInput.lineCount", { n: ctx.lineCount }, ctx.lineCount);
  }
  return ctx.fileName;
});

const ideContextEnabled = computed(() => {
  return !!(uiStore.ideContext && uiStore.ideContextEnabled);
});

const ideContextTooltip = computed(() => {
  const ctx = uiStore.ideContext;
  const action = ideContextEnabled.value ? t("chatInput.excludeContext") : t("chatInput.includeContext");
  if (!ctx) return action;
  return `${ctx.filePath}\n\n${action}`;
});

function toggleIdeContext() {
  uiStore.toggleIdeContext();
}

const fileInputRef = ref<HTMLInputElement | null>(null);

async function attachChosenImages(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  // as a paste: a draft still being read takes no image
  if (draft.readOnly.value) return;
  for (const file of files) {
    const result = await addImageFromFile(file);
    if (result.error) toast.error(result.error);
  }
  textareaRef.value?.focus();
}

function handleSend() {
  // A prompt sent mid-switch would land in a fresh session in another folder; the draft stays in the box. A draft still being
  // read would send without its stored part.
  if (!canSend.value || settingsStore.workspaceFolderSwitchPending || props.sendBlocked || draft.readOnly.value) return;
  const text = inputText.value.trim();

  const imageBlocks = imagesToContentBlocks();
  const elementBlocks = elementsToContentBlocks();
  const hasBlocks = imageBlocks.length > 0 || elementBlocks.length > 0;
  const content: string | UserContentBlock[] = hasBlocks
    ? [...elementBlocks, ...imageBlocks, ...(text ? [{ type: "text" as const, text }] : [])]
    : text;

  // A rejected steer returns before addEntry and the clear below, so the draft stays in the box.
  const steer = parseSteerCommand(content);
  if (steer.kind === "usage" || steer.kind === "elements") {
    streamingStore.addViewErrorMessage(t(steer.kind === "usage" ? "steerCommand.usage" : "steerCommand.noElements"));
    return;
  }
  addEntry(text);

  if (steer.kind === "steer") {
    emit("steer", { agentId: steer.agentId, message: steer.message, images: steer.images }, holdSteerDraft());
  } else {
    dispatch(content, uiStore.terminalAttachments.map((attachment) => attachment.id));
  }

  inputText.value = "";
  clearImages();
  clearElements();
  resetHistory();
}

// Pending attachments go only with a message sent now; a queued one leaves the chips for the next send.
function dispatch(content: string | UserContentBlock[], terminalAttachmentIds: string[] = []) {
  if (props.isProcessing) emit("queue", content);
  else emit("send", content, ideContextEnabled.value, terminalAttachmentIds);
}

function removeTerminalAttachment(id: string) {
  postMessage({ type: "removeTerminalAttachment", id });
}

/** Sends `prompt` on its own; the draft and its attachments stay staged in the box. False when the send was blocked. */
function sendPrompt(prompt: string): boolean {
  if (settingsStore.workspaceFolderSwitchPending || props.sendBlocked) return false;
  dispatch(prompt);
  return true;
}

function handleButtonClick() {
  if (canSend.value) {
    handleSend();
  } else if (props.isProcessing) {
    handleCancel();
  }
}

function handleKeydown(event: KeyboardEvent) {
  // An IME commits its candidate with Enter, and Windows reports that commit as keyCode 229 only.
  if (event.isComposing || event.keyCode === 229) return;

  // Only a bare Shift+Tab cycles the mode; Ctrl/Cmd/Alt+Shift+Tab belong to the host (previous tab or editor).
  if (event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    // A design chat's mode never cycles, so there Shift+Tab moves focus back.
    if (designChat.value) return;
    event.preventDefault();
    cycleMode();
    return;
  }

  // readonly stops typing only: Enter (a newline or a send) and the arrows' prompt history would still change a draft being read
  if (draft.readOnly.value && (event.key === "Enter" || event.key === "ArrowUp" || event.key === "ArrowDown")) {
    if (event.key === "Enter") event.preventDefault();
    event.stopPropagation();
    return;
  }

  if (slashCommandOpen.value) {
    if (["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"].includes(event.key)) {
      const handled = handleSlashCommandKeyDown(event);
      if (handled) {
        event.preventDefault();
        return;
      }
    }
  }

  if (atMentionOpen.value) {
    if (["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape"].includes(event.key)) {
      const handled = handleAtMentionKeyDown(event);
      if (handled) {
        event.preventDefault();
        return;
      }
    }
  }

  if (event.key === "Enter") {
    if (event.shiftKey) {
      event.preventDefault();
      const textarea = textareaRef.value;
      if (textarea) {
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        inputText.value = inputText.value.substring(0, start) + "\n" + inputText.value.substring(end);
        nextTick(() => {
          textarea.selectionStart = textarea.selectionEnd = start + 1;
          textarea.scrollTop = textarea.scrollHeight;
        });
      }
    } else {
      event.preventDefault();
      event.stopPropagation();
      handleSend();
    }
    return;
  }

  if (event.key === "ArrowUp") {
    event.stopPropagation();
    const textarea = textareaRef.value;
    if (textarea && (textarea.value === "" || isCursorAtStart(textarea))) {
      event.preventDefault();
      captureOriginal(inputText.value);
      navigateUp();
    }
    return;
  }

  if (event.key === "ArrowDown") {
    event.stopPropagation();
    const textarea = textareaRef.value;
    if (isNavigating.value && textarea && isCursorAtEnd(textarea)) {
      event.preventDefault();
      navigateDown();
    }
    return;
  }
}

function handleInput() {
  if (isNavigating.value) {
    resetHistory();
  }
  checkAndUpdateMention();
  checkAndUpdateSlashCommand();
}

async function handlePaste(event: ClipboardEvent) {
  if (!event.clipboardData || draft.readOnly.value) return;

  const hasImages = Array.from(event.clipboardData.items).some((item) => item.kind === "file" && item.type.startsWith("image/"));

  if (hasImages) {
    event.preventDefault();
    await addImageFromClipboard(event.clipboardData);
  }
}

function handleCancel() {
  emit("cancel");
}

function handleGlobalKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || !props.isProcessing || props.settingsOpen) {
    return;
  }
  // Escape inside a dialog, an open menu, a dock prompt card or the bar over it belongs there, never to the run.
  if (event.target instanceof Element && event.target.closest(`[role="dialog"], [role="alertdialog"], [role="menu"], ${DOCK_PROMPT_SELECTOR}, ${PROMPT_QUEUE_SELECTOR}`)) {
    return;
  }
  event.preventDefault();
  handleCancel();
}

let unsubBus: (() => void) | null = null;

onMounted(() => {
  window.addEventListener("keydown", handleGlobalKeydown);
  unsubBus = elementAttachmentBus.on(addElement);
  for (const { image, origin } of takeCapturedImages()) addCapturedImage(image, origin);
});

onUnmounted(() => {
  window.removeEventListener("keydown", handleGlobalKeydown);
  unsubBus?.();
});
</script>

<template>
  <div class="@container relative shrink-0">
    <AtMentionPopup
      v-model:selected-index="atMentionSelectedIndex"
      :is-open="atMentionOpen"
      :items="atMentionItems"
      :list-id="MENTION_LIST_ID"
      :anchor-element="cardRef"
      :query="atMentionQuery"
      :is-loading="atMentionLoading"
      @select="selectAtMentionItem(atMentionItems.indexOf($event))"
      @close="closeAtMention"
    />

    <SlashCommandPopup
      v-model:selected-index="slashCommandSelectedIndex"
      :is-open="slashCommandOpen"
      :commands="slashCommandCommands"
      :list-id="COMMAND_LIST_ID"
      :anchor-element="cardRef"
      :query="slashCommandQuery"
      :is-loading="slashCommandMode === 'agent' ? slashCommandAgentsLoading : slashCommandLoading"
      :mode="slashCommandMode"
      :agents="slashCommandAgents"
      :inactive-reason="slashCommandInactiveReason"
      @select="selectSlashCommandItem($event)"
      @close="closeSlashCommand"
    />

    <!-- the live region stays in the page, so a screen reader announces a line that appears in it; it holds short text only -->
    <div role="status">
      <p
        v-if="yoloRefused"
        data-testid="yolo-refused"
        class="mb-1.5 flex min-w-0 items-center gap-1.5 px-1 text-xs text-(--d-muted) d-fade-in"
      >
        <LockOpen
          class="size-3 shrink-0"
          aria-hidden="true"
        />
        <i18n-t
          v-if="chatHost"
          keypath="chatInput.yolo.refusedOnHost"
          tag="span"
          class="flex min-w-0 flex-wrap items-center gap-1"
          scope="global"
        >
          <template #host>
            <HostBadge
              :name="chatHost.name"
              :color="chatHost.color"
            />
          </template>
        </i18n-t>
        <span v-else>{{ t("chatInput.yolo.refused") }}</span>
      </p>
      <p
        v-if="draft.tooLarge.value"
        data-testid="composer-draft-too-large"
        class="mb-1.5 flex min-w-0 items-center gap-1.5 px-1 text-xs text-(--d-warning-text) d-fade-in"
      >
        <CircleAlert
          class="size-3 shrink-0"
          aria-hidden="true"
        />
        <span class="min-w-0 text-pretty">{{ t("chatInput.draftTooLarge") }}</span>
      </p>
      <p
        v-if="draft.readFailed.value"
        data-testid="composer-draft-read-failed"
        class="mb-1.5 flex min-w-0 items-center gap-1.5 px-1 text-xs text-(--d-warning-text) d-fade-in"
      >
        <CircleAlert
          class="size-3 shrink-0"
          aria-hidden="true"
        />
        <span class="min-w-0 text-pretty">{{ t("chatInput.draftReadFailed") }}</span>
      </p>
      <span
        v-if="restoreAnnouncement"
        class="sr-only"
        data-testid="restore-notice-announcement"
      >{{ restoreAnnouncement }}</span>
    </div>
    <RestoreNotice
      :refusals="uiStore.restoreRefusals"
      :full="attachmentsFull"
      @focus-composer="focus"
    />

    <div
      ref="cardRef"
      class="group/composer relative rounded-2xl border border-(--d-border2) bg-(--surface-input) shadow-[0_1px_2px_rgb(0_0_0/.15)] transition-colors duration-200 focus-within:border-(--d-accent-fill)"
      data-testid="composer"
      :data-file-drop="fileDropping || undefined"
      @dragenter="onFileDragEnter"
      @dragover="onFileDragOver"
      @dragleave="onFileDragLeave"
      @drop="onFileDrop"
    >
      <Transition name="t-fade">
        <div
          v-if="fileDropping"
          data-testid="composer-drop-target"
          class="composer-drop-target pointer-events-none absolute inset-0 z-5 flex items-center justify-center gap-2 rounded-2xl border-[1.5px] border-dashed border-(--d-accent-fill) bg-(--d-accent-soft) font-medium text-(--d-accent-text)"
        >
          <AtSign
            aria-hidden="true"
            class="size-3.75"
          />
          {{ t("composer.dropToMention") }}
        </div>
      </Transition>
      <span
        class="pointer-events-none absolute -inset-1.25 rounded-[calc(var(--radius-2xl)+var(--spacing)*1.25)] border-4 border-(--d-accent-soft) opacity-0 transition-opacity duration-200 group-focus-within/composer:opacity-100"
        aria-hidden="true"
      />
      <!-- Host state that rides above the text, such as the worktree opt-in chip (D30). -->
      <slot name="chips" />
      <TerminalAttachmentStrip
        :attachments="uiStore.terminalAttachments"
        @remove="removeTerminalAttachment"
        @focus-composer="focus"
      />
      <ElementAttachmentStrip
        :attachments="elementAttachments"
        @remove="removeElement"
      />
      <ImageThumbnailStrip
        :attachments="imageAttachments"
        @remove="removeImage"
      />

      <!-- field-sizing ignores rows, so min-h is the two rows plus pt-3 and pb-1.5, rounded to whole px at the default font. -->
      <textarea
        ref="textareaRef"
        v-model="inputText"
        :placeholder="draft.readOnly.value ? t('chatInput.placeholderLoading') : isProcessing ? t('chatInput.placeholderQueued') : t('chatInput.placeholder')"
        :aria-label="t('composer.inputLabel')"
        aria-autocomplete="list"
        :aria-controls="autocompleteListId"
        :aria-activedescendant="activeOptionId"
        rows="2"
        :readonly="draft.readOnly.value"
        :aria-busy="draft.readOnly.value || undefined"
        class="relative block max-h-50 min-h-[round(calc(2lh+var(--spacing)*4.5),0.0625rem)] w-full resize-none overflow-x-hidden overflow-y-auto bg-transparent px-3.5 pb-1.5 pt-3 text-13.5/draft text-(--d-text) field-sizing-content placeholder:text-(--d-faint) focus-visible:outline-hidden"
        @keydown="handleKeydown"
        @input="handleInput"
        @paste="handlePaste"
      />

      <!-- The row wraps, so it never overflows: labels fold through the container breakpoints, then whole controls move down. -->
      <div class="relative flex flex-wrap items-center gap-1 px-2 pb-2 pt-1.5">
        <!-- The mode control, which a design chat holds at default: disabled, yet focusable so its tooltip shows. -->
        <Tooltip v-if="designChat">
          <TooltipTrigger as-child>
            <button
              type="button"
              aria-disabled="true"
              class="d-tone-design flex h-7 shrink-0 cursor-default items-center gap-1.5 rounded-full border border-(--tone)/35 bg-(--tone)/10 py-0 ps-0.75 pe-2.5 text-xs font-medium focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-(--d-design-fill) @max-[28.75rem]:pe-0.75"
              :aria-describedby="designModeHintId"
              data-testid="composer-mode"
              data-mode="design"
            >
              <span
                class="flex size-5 items-center justify-center rounded-full bg-(--tone)/18 text-(--d-design)"
                aria-hidden="true"
              >
                <Palette class="size-3" />
              </span>
              <span class="whitespace-nowrap @max-[28.75rem]:sr-only">{{ t("design.mode.label") }}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            data-testid="composer-mode-design-tooltip"
          >
            {{ t("design.mode.tooltip") }}
          </TooltipContent>
        </Tooltip>
        <span
          v-if="designChat"
          :id="designModeHintId"
          class="sr-only"
        >{{ t("design.mode.tooltip") }}</span>
        <button
          v-else
          type="button"
          class="d-press flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-(--d-border2) py-0 ps-0.75 pe-2.5 text-xs font-medium transition-colors duration-200 hover:bg-(--d-hover) @max-[28.75rem]:pe-0.75"
          :class="currentModeConfig.color"
          :title="t('composer.modeCycle', { mode: currentModeConfig.label })"
          :aria-label="t('composer.modeCycle', { mode: currentModeConfig.label })"
          data-testid="composer-mode"
          @click="cycleMode"
        >
          <span
            class="relative flex"
            aria-hidden="true"
          >
            <span
              class="absolute inset-y-0 inset-s-0 w-5 rounded-full bg-current/15 transition-transform duration-300 ease-(--ease-spring)"
              :style="{ transform: `translateX(${modeIndex * 100}%)` }"
            />
            <span
              v-for="mode in modeOrder"
              :key="mode"
              class="relative flex size-5 items-center justify-center transition-opacity duration-200"
              :class="mode === permissionMode ? 'opacity-100' : 'opacity-40'"
            >
              <component
                :is="modeConfig[mode].icon"
                class="size-3"
              />
            </span>
          </span>
          <Transition
            name="t-fade"
            mode="out-in"
          >
            <span
              :key="permissionMode"
              class="whitespace-nowrap @max-[28.75rem]:hidden"
            >{{ currentModeConfig.label }}</span>
          </Transition>
        </button>

        <button
          v-if="yoloAllowed || yoloLocked"
          type="button"
          class="d-press flex h-7 shrink-0 items-center gap-1.25 rounded-full px-2.25 text-xs font-medium transition-colors duration-200"
          :class="dangerouslySkipPermissions
            ? 'bg-[color-mix(in_srgb,var(--d-danger-fill)_14%,transparent)] text-(--d-danger-text)'
            : yoloLocked
              ? ['text-(--d-faint)', askingYolo ? 'cursor-default' : 'hover:bg-(--d-hover) hover:text-(--d-muted)']
              : 'text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text)'"
          :aria-pressed="dangerouslySkipPermissions"
          :aria-haspopup="yoloLocked ? 'dialog' : undefined"
          :aria-describedby="yoloLocked ? yoloLockedId : undefined"
          :aria-disabled="askingYolo ? 'true' : undefined"
          :title="yoloLocked && chatHost ? t('chatInput.yolo.locked', { host: chatHost.name }) : t('chatInput.yolo.tooltip')"
          data-testid="composer-yolo"
          :data-locked="yoloLocked ? '' : undefined"
          @click="onYoloClick"
        >
          <Lock
            v-if="yoloLocked"
            class="size-3"
            aria-hidden="true"
          />
          <LockOpen
            v-else
            class="size-3"
            aria-hidden="true"
          />
          <span class="@max-[25rem]:sr-only">{{ dangerouslySkipPermissions ? t("chatInput.yolo.active") : t("chatInput.yolo.inactive") }}</span>
        </button>
        <!-- outside the button, so it describes the button without joining its name -->
        <span
          v-if="yoloLocked && chatHost"
          :id="yoloLockedId"
          class="sr-only"
        >{{ t("chatInput.yolo.locked", { host: chatHost.name }) }}</span>

        <button
          v-if="settingsStore.hostCapabilities.ideContext"
          type="button"
          class="flex h-7 min-w-0 items-center gap-1.25 rounded-full px-2.25 text-xs transition-colors hover:bg-(--d-hover)"
          :class="ideContextEnabled ? 'text-(--d-text)' : 'text-(--d-faint) hover:text-(--d-faint-text)'"
          :aria-pressed="ideContextEnabled"
          :title="ideContextTooltip"
          data-testid="composer-ide"
          @click="toggleIdeContext"
        >
          <component
            :is="uiStore.ideContext?.type === 'selection' ? Eye : Code"
            class="size-3 shrink-0"
            aria-hidden="true"
          />
          <span
            class="truncate font-mono text-11.5 @max-[25rem]:hidden"
            :class="{ 'line-through': !ideContextEnabled && uiStore.ideContext }"
          >{{ ideContextLabel }}</span>
        </button>

        <!-- Each chatChrome scope root of the message box holds one button, in an unscoped box of that button's own size
             (.control-box), so nothing a theme does inside it moves a control of this wrapping row or changes the box's height.
             Its data-part hook is CSS_HOOKS' (docs/themes.md "Hooks"). -->
        <span
          class="control-box flex flex-none size-7 overflow-clip"
          data-testid="composer-mention-box"
        >
          <span
            class="flex size-full"
            data-theme-scope="chatChrome"
          >
            <button
              type="button"
              class="d-tool-btn size-7 min-w-7 rounded-full px-0"
              :title="t('composer.mention')"
              :aria-label="t('composer.mention')"
              data-testid="composer-mention"
              data-part="mention"
              @click="startMention"
            >
              <AtSign
                class="size-3.5"
                aria-hidden="true"
              />
            </button>
          </span>
        </span>
        <span
          class="control-box flex flex-none size-7 overflow-clip"
          data-testid="composer-attach-box"
        >
          <span
            class="flex size-full"
            data-theme-scope="chatChrome"
          >
            <button
              type="button"
              class="d-tool-btn size-7 min-w-7 rounded-full px-0"
              :title="t('composer.attachImage')"
              :aria-label="t('composer.attachImage')"
              :disabled="draft.readOnly.value"
              data-testid="composer-attach"
              data-part="attach"
              @click="fileInputRef?.click()"
            >
              <Paperclip
                class="size-3.5"
                aria-hidden="true"
              />
            </button>
          </span>
        </span>
        <input
          ref="fileInputRef"
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          class="hidden"
          tabindex="-1"
          aria-hidden="true"
          @change="attachChosenImages"
        >
        <span
          v-if="attachmentsFull"
          data-testid="composer-attachment-count"
          class="ms-1 shrink-0 text-11 text-(--d-warning-text)"
        >{{ t("chatInput.attachmentCount", { n: uiStore.terminalAttachments.length, max: MAX_PENDING_TERMINAL_ATTACHMENTS }) }}</span>

        <div class="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
          <Transition name="t-fade">
            <span
              v-if="isProcessing && canSend"
              class="me-1 min-w-0 truncate text-11 text-(--d-warning)"
              data-testid="composer-will-queue"
            >
              {{ t("chatInput.willQueue") }}
            </span>
          </Transition>

          <ModelEffortPopover />

          <!-- No scope root: its recording pulse (d-ring) grows past the button, which a root's paint clip would cut. -->
          <button
            v-if="settingsStore.voiceControlsAvailable && (!isProcessing || isWakeMode)"
            type="button"
            class="d-tool-btn size-7.5 min-w-7.5 rounded-9 px-0"
            :class="micButtonClass"
            :disabled="voiceMicDisabled"
            :title="voiceTooltip"
            :aria-label="voiceTooltip"
            data-testid="composer-voice"
            @click="handleVoiceToggle"
          >
            <LoaderCircle
              v-if="micShowsSpinner"
              class="size-3.75 d-spinning"
              aria-hidden="true"
            />
            <Mic
              v-else
              class="size-3.75"
              aria-hidden="true"
            />
          </button>

          <!-- A run control like the mode and model controls, so no scope root; its glow is the box's, which the box's clip
               would cut on the button. -->
          <span
            class="control-box flex flex-none size-8 overflow-clip rounded-10"
            :class="canSend && 'shadow-[0_4px_14px_var(--d-accent-soft)]'"
            data-testid="composer-send-box"
          >
            <button
              type="button"
              class="d-press flex size-8 shrink-0 items-center justify-center rounded-10 transition-colors duration-200"
              :class="isProcessing && !canSend
                ? 'bg-(--d-danger-fill) text-(--d-on-danger)'
                : canSend
                  ? 'bg-(--d-accent-fill) text-(--d-on-accent)'
                  : 'bg-(--d-hover) text-(--d-faint)'"
              :disabled="canSend ? settingsStore.workspaceFolderSwitchPending || sendBlocked !== undefined || draft.readOnly.value : !isProcessing"
              :title="isProcessing && !canSend ? t('composer.stop') : canSend && sendBlocked ? sendBlocked : t('composer.send')"
              :aria-label="isProcessing && !canSend ? t('composer.stop') : t('composer.send')"
              data-testid="composer-send"
              @click="handleButtonClick"
            >
              <span
                v-if="isProcessing && !canSend"
                class="size-2.75 rounded-[calc(0.1875rem*var(--d-radius-scale,1))] bg-current"
                aria-hidden="true"
              />
              <ArrowUp
                v-else
                class="size-4"
                aria-hidden="true"
              />
            </button>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
