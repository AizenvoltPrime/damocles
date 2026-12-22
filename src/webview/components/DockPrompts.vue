<script setup lang="ts">
import { defineAsyncComponent, nextTick, ref } from 'vue';
import type { FormValues } from '@shared/types/forms';
import type { QuestionAnnotations } from '@shared/types/permissions';
import { useAnswerPermission } from '@/composables/useAnswerPermission';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { DOCK_PROMPT_SELECTOR, focusDockPrompt } from '@/composables/useDockPrompt';
import { useConnectionStore } from '@/stores/useConnectionStore';
import { useFormStore } from '@/stores/useFormStore';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { usePromptQueueStore } from '@/stores/usePromptQueueStore';
import { useQuestionStore } from '@/stores/useQuestionStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useStreamingStore } from '@/stores/useStreamingStore';
import DesignApprovalPrompt from './design/DesignApprovalPrompt.vue';
import DesignVersionPrompt from './design/DesignVersionPrompt.vue';
import ElicitationPrompt from './ElicitationPrompt.vue';
import PermissionPrompt from './PermissionPrompt.vue';
import PromptQueueBar from './PromptQueueBar.vue';
import SignInPrompt from './SignInPrompt.vue';

const QuestionPrompt = defineAsyncComponent(() => import('./QuestionPrompt.vue'));
const FormPrompt = defineAsyncComponent(() => import('./FormPrompt.vue'));
const SkillApprovalPrompt = defineAsyncComponent(() => import('./SkillApprovalPrompt.vue'));
// Desktop only: rendered while core holds a theme prompt, which VS Code never raises, so its webview never fetches them.
const ThemeChangePrompt = defineAsyncComponent(() => import('./theme/ThemeChangePrompt.vue'));
const ThemeScreenshotPrompt = defineAsyncComponent(() => import('./theme/ThemeScreenshotPrompt.vue'));
const ThemeInstallPrompt = defineAsyncComponent(() => import('./theme/ThemeInstallPrompt.vue'));

// The prompts docked above the composer, one card at a time (docs/invariants.md "Webview overlays").
const emit = defineEmits<{
  /** The last card, or the bar, left while it held focus; the page hands focus on. */
  (e: 'release-focus'): void;
}>();

const { postMessage } = usePlatformBridge();
const queue = usePromptQueueStore();
const connectionStore = useConnectionStore();
const permissionStore = usePermissionStore();
const questionStore = useQuestionStore();
const formStore = useFormStore();
const settingsStore = useSettingsStore();
const streamingStore = useStreamingStore();

const answerPermission = useAnswerPermission();

const cardsRef = ref<HTMLElement | null>(null);
// Focus a card let go of as it left goes to the card that took its place.
function handOnFocus(): void {
  if (queue.shown === null) {
    emit('release-focus');
    return;
  }
  void nextTick(() => {
    const card = cardsRef.value?.querySelector<HTMLElement>(DOCK_PROMPT_SELECTOR);
    if (card) focusDockPrompt(card);
  });
}

function answerQuestion(toolUseId: string, answers: Record<string, string> | null, annotations?: QuestionAnnotations): void {
  postMessage({ type: 'answerQuestion', toolUseId, answers, ...(annotations && { annotations }) });
  questionStore.removeQuestion(toolUseId);
}

function answerForm(toolUseId: string, values: FormValues | null): void {
  postMessage({ type: 'answerForm', toolUseId, values });
  formStore.removeForm(toolUseId);
}

function answerSkill(toolUseId: string, approved: boolean, options?: { approvalMode?: 'acceptEdits' | 'manual'; customMessage?: string }): void {
  if (approved) {
    streamingStore.updateToolStatus(toolUseId, 'completed');
  } else {
    streamingStore.updateToolStatus(toolUseId, 'denied', options?.customMessage !== undefined ? { feedback: options.customMessage } : {});
  }

  if (options?.approvalMode === 'acceptEdits' && settingsStore.currentSettings.permissionMode !== 'plan') {
    postMessage({ type: 'setPermissionMode', mode: 'acceptEdits' });
    settingsStore.setPermissionMode('acceptEdits');
  }

  postMessage({
    type: 'approveSkill',
    toolUseId,
    approved,
    ...(options?.approvalMode !== undefined && { approvalMode: options.approvalMode }),
    ...(options?.customMessage !== undefined && { customMessage: options.customMessage }),
  });
  permissionStore.removeSkillApproval(toolUseId);
}
</script>

<template>
  <!-- Outside the inert cards: the prompts of a host that is away can still be walked through. -->
  <PromptQueueBar @release-focus="emit('release-focus')" />
  <!-- The entrance and the leave are this box's, so a switch between two prompts plays neither and never holds two cards. -->
  <Transition name="t-up">
    <!-- An answer could not reach core while the host is away: the prompts stay readable but take no input. -->
    <!-- The larger scroll margin brings the bar into view with its card. -->
    <div
      v-if="queue.shown"
      ref="cardsRef"
      class="d-dim-transition empty:hidden"
      :class="{
        'opacity-(--d-opacity-disabled)': connectionStore.awayShown,
        '**:data-trusted-ready:scroll-mt-[3rem]': queue.total > 1,
        'd-leave-tuck': queue.shown.kind === 'permission' && queue.shown.request.controlFile,
      }"
      :inert="connectionStore.away"
      data-testid="chat-prompts"
    >
      <!-- One component per request, so what the user typed in it lasts until it is answered; each draws its card only while
           it is the shown one, as a new element every time, which starts held (useTrustedVisibility). -->
      <template
        v-for="prompt in queue.prompts"
        :key="prompt.key"
      >
        <PermissionPrompt
          v-if="prompt.kind === 'permission'"
          :visible="prompt.key === queue.shown.key"
          :tool-use-id="prompt.request.toolUseId"
          :tool-name="prompt.request.toolName"
          :tool-input="prompt.request.toolInput"
          :file-path="prompt.request.filePath"
          :prompt="prompt.request.prompt"
          :image-model="prompt.request.imageModel"
          :patch="prompt.request.patch"
          :patch-omitted="prompt.request.patchOmitted"
          :unsaved-changes="prompt.request.unsavedChanges"
          :command="prompt.request.command"
          :owner="prompt.request.owner"
          :agent-description="prompt.request.agentDescription"
          :suggestions="prompt.request.suggestions"
          :title="prompt.request.title"
          :subtitle="prompt.request.subtitle"
          :facts="prompt.request.facts"
          :content="prompt.request.content"
          :always-allow-label="prompt.request.alwaysAllowLabel"
          :control-file="prompt.request.controlFile"
          @approve="(approved, options) => answerPermission(prompt.request.toolUseId, approved, options)"
        />
        <QuestionPrompt
          v-else-if="prompt.kind === 'question'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @submit="(answers, annotations) => answerQuestion(prompt.request.toolUseId, answers, annotations)"
          @cancel="answerQuestion(prompt.request.toolUseId, null)"
        />
        <FormPrompt
          v-else-if="prompt.kind === 'form'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @submit="(values) => answerForm(prompt.request.toolUseId, values)"
          @cancel="answerForm(prompt.request.toolUseId, null)"
        />
        <SkillApprovalPrompt
          v-else-if="prompt.kind === 'skill'"
          :visible="prompt.key === queue.shown.key"
          :request-id="prompt.request.toolUseId"
          :skill-name="prompt.request.skillName"
          :skill-description="prompt.request.skillDescription"
          @approve="(approved, options) => answerSkill(prompt.request.toolUseId, approved, options)"
        />
        <ElicitationPrompt
          v-else-if="prompt.kind === 'elicitation'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
        />
        <SignInPrompt
          v-else-if="prompt.kind === 'signIn'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
        />
        <DesignVersionPrompt
          v-else-if="prompt.kind === 'designVersion'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
        />
        <DesignApprovalPrompt
          v-else-if="prompt.kind === 'designApproval'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @release-focus="handOnFocus"
        />
        <ThemeChangePrompt
          v-else-if="prompt.kind === 'themeChange'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @release-focus="handOnFocus"
        />
        <ThemeScreenshotPrompt
          v-else-if="prompt.kind === 'themeScreenshot'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @release-focus="handOnFocus"
        />
        <ThemeInstallPrompt
          v-else-if="prompt.kind === 'themeInstall'"
          :visible="prompt.key === queue.shown.key"
          :request="prompt.request"
          @release-focus="handOnFocus"
        />
      </template>
    </div>
  </Transition>
</template>
