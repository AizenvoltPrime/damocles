import { computed, ref, shallowRef, watch } from 'vue';
import { defineStore } from 'pinia';
import type { AttentionKind } from '@shared/types/messages';
import type { ElicitationRequest } from '@shared/types/elicitation';
import type { PendingFormInfo } from '@shared/types/forms';
import type { PendingPermissionInfo, PendingQuestionInfo } from '@shared/types/permissions';
import { useChatHost } from '@/composables/useChatHost';
import { useDesignStore, type DesignApprovalPromptView, type DesignVersionPromptView } from './useDesignStore';
import { useElicitationStore } from './useElicitationStore';
import { useFormStore } from './useFormStore';
import { usePermissionStore, type PendingSignIn, type PendingSkillApproval } from './usePermissionStore';
import { useQuestionStore } from './useQuestionStore';
import { useThemePromptStore, type ThemeChangePromptView, type ThemeInstallPromptView, type ThemeScreenshotPromptView } from './useThemePromptStore';

interface PromptRequests {
  permission: PendingPermissionInfo;
  skill: PendingSkillApproval;
  question: PendingQuestionInfo;
  form: PendingFormInfo;
  elicitation: ElicitationRequest;
  signIn: PendingSignIn;
  designVersion: DesignVersionPromptView;
  designApproval: DesignApprovalPromptView;
  themeChange: ThemeChangePromptView;
  themeScreenshot: ThemeScreenshotPromptView;
  themeInstall: ThemeInstallPromptView;
}
export type PromptKind = keyof PromptRequests;
export type PendingPrompt = { [K in PromptKind]: { readonly kind: K; readonly id: string; readonly key: string; readonly request: PromptRequests[K] } }[PromptKind];

// The attention a desktop notification of each kind asks for (`promptEntry`, main's notification-center.ts).
const ATTENTION: Readonly<Record<PromptKind, Exclude<AttentionKind, 'plan'>>> = {
  permission: 'approval', skill: 'approval', designApproval: 'approval', themeChange: 'approval', themeScreenshot: 'approval', themeInstall: 'approval',
  question: 'question', form: 'question', elicitation: 'question', signIn: 'question', designVersion: 'question',
};

const keyOf = (kind: PromptKind, id: string): string => `${kind}:${id}`;

/**
 * The prompts docked above the composer, one queue over every kind in the order they arrived, of which the dock shows one.
 * The shown one stays while others arrive; once it is answered or withdrawn the one after it takes its place, else the last.
 */
export const usePromptQueueStore = defineStore('promptQueue', () => {
  const permissions = usePermissionStore();
  const questions = useQuestionStore();
  const forms = useFormStore();
  const elicitations = useElicitationStore();
  const designs = useDesignStore();
  const themes = useThemePromptStore();
  // the sign-in card names its host, so a sign-in waits until main has named one
  const host = useChatHost();

  const pending = computed<ReadonlyMap<string, PendingPrompt>>(() => {
    const entries = <K extends PromptKind>(kind: K, requests: readonly PromptRequests[K][], id: (request: PromptRequests[K]) => string) =>
      requests.map((request) => ({ kind, id: id(request), key: keyOf(kind, id(request)), request }) as PendingPrompt);
    return new Map([
      ...entries('permission', Object.values(permissions.pendingPermissions), (request) => request.toolUseId),
      ...entries('question', questions.pendingQuestions, (request) => request.toolUseId),
      ...entries('form', forms.pendingForms, (request) => request.toolUseId),
      ...entries('skill', permissions.pendingSkillApprovals, (request) => request.toolUseId),
      ...entries('elicitation', elicitations.pendingElicitations, (request) => request.elicitationId),
      ...entries('signIn', host.value ? permissions.pendingSignIns : [], (request) => request.requestId),
      ...entries('designVersion', designs.versionPrompts, (request) => request.promptId),
      ...entries('designApproval', designs.approvalPrompts, (request) => request.promptId),
      ...entries('themeChange', themes.changePrompts, (request) => request.promptId),
      ...entries('themeScreenshot', themes.screenshotPrompts, (request) => request.promptId),
      ...entries('themeInstall', themes.installPrompts, (request) => request.promptId),
    ].map((prompt) => [prompt.key, prompt]));
  });

  const order = shallowRef<readonly string[]>([]);
  const shownKey = ref<string | null>(null);

  // sync: each store's change is one arrival or departure, so the order across the stores is the order core posted them in
  watch(pending, (now) => {
    const was = order.value;
    const next = [...was.filter((key) => now.has(key)), ...[...now.keys()].filter((key) => !was.includes(key))];
    if (shownKey.value === null || !now.has(shownKey.value)) {
      const place = shownKey.value === null ? 0 : was.slice(0, was.indexOf(shownKey.value)).filter((key) => now.has(key)).length;
      shownKey.value = next[Math.min(place, next.length - 1)] ?? null;
    }
    order.value = next;
  }, { immediate: true, flush: 'sync' });

  const prompts = computed(() => order.value.flatMap((key) => pending.value.get(key) ?? []));
  const shown = computed(() => (shownKey.value === null ? null : pending.value.get(shownKey.value) ?? null));
  const total = computed(() => order.value.length);
  /** The shown prompt's place in the queue, from 1. */
  const position = computed(() => (shownKey.value === null ? 0 : order.value.indexOf(shownKey.value) + 1));

  /** Whether the dock shows this request: false from the moment it is answered, withdrawn or moved away from. */
  function isShown(kind: PromptKind, id: string): boolean {
    return shownKey.value === keyOf(kind, id);
  }

  /** Shows the next prompt (`1`) or the previous one (`-1`), around the ends. */
  function step(by: 1 | -1): void {
    if (total.value === 0) return;
    shownKey.value = order.value[(position.value - 1 + by + total.value) % total.value] ?? null;
  }

  /** Shows the first prompt a notification of `attention` stands for, or keeps the shown one when it is one; its key, or null with none. */
  function showFor(attention: Exclude<AttentionKind, 'plan'>): string | null {
    const asked = (prompt: PendingPrompt | null | undefined): boolean => prompt != null && ATTENTION[prompt.kind] === attention;
    if (!asked(shown.value)) {
      const first = prompts.value.find(asked);
      if (!first) return null;
      shownKey.value = first.key;
    }
    return shownKey.value;
  }

  const REMOVE: Readonly<Record<PromptKind, (id: string) => void>> = {
    permission: permissions.removePermission, skill: permissions.removeSkillApproval, question: questions.removeQuestion, form: forms.removeForm,
    elicitation: elicitations.removeElicitation, signIn: permissions.resolveSignIn, designVersion: designs.removeVersionPrompt, designApproval: designs.removeApprovalPrompt,
    themeChange: themes.removeChangePrompt, themeScreenshot: themes.removeScreenshotPrompt, themeInstall: themes.removeInstallPrompt,
  };
  /**
   * Drops every prompt core no longer holds open (`openIds`, from the session state): an aborted agent's, or one answered in
   * another view. Core publishes a prompt's id before it posts the request, so one just raised is never dropped.
   */
  function dropClosed(openIds: ReadonlySet<string>): void {
    for (const { kind, id } of prompts.value) if (!openIds.has(id)) REMOVE[kind](id);
  }

  return { prompts, shown, total, position, isShown, step, showFor, dropClosed };
});
