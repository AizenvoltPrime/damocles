import { ref, computed, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import type { PendingPermissionInfo } from '@shared/types/permissions';
import type { PlanApprovalDesignLink } from '@shared/types/design';
import type { LocalizedText } from '@shared/localized-text';
import type { ViewText } from '@/composables/useLocalizedText';

export type ControlFileAnswer = 'allowed' | 'rejected';

interface PendingPlanApproval {
  toolUseId: string;
  planContent: string;
  planVersion?: number;
  designLink?: PlanApprovalDesignLink;
  designLinks?: PlanApprovalDesignLink[];
}

interface ApprovedPlanInfo {
  approvalMode: 'acceptEdits' | 'manual';
}

// A turn waiting for its pinned device's sign-in (Sign-in needed); provider is a pi provider id; reason: that device's
// sign-ins are not known yet, and why.
export interface PendingSignIn {
  requestId: string;
  provider: string;
  reason?: LocalizedText;
}

interface PendingSkillApproval {
  toolUseId: string;
  skillName: string;
  skillDescription?: string;
}

export const usePermissionStore = defineStore('permission', () => {
  const pendingPermissions = ref<Record<string, PendingPermissionInfo>>({});
  const pendingPlanApproval = ref<PendingPlanApproval | null>(null);
  const isPlanOverlayVisible = ref(false);
  const pendingSkillApproval = ref<PendingSkillApproval | null>(null);
  const approvedPlans = ref<Record<string, ApprovedPlanInfo>>({});
  const pendingSignIns = ref<PendingSignIn[]>([]);
  // A prompt's approvedStatus after Yes (or a control-file prompt's rejection after No), shown in its place until the next
  // prompt or the user's next message.
  const approvedStatus = shallowRef<ViewText | null>(null);
  // How the user answered each control-file prompt in this view, which its tool card names; not kept across a reload.
  const controlFileAnswers = ref<Record<string, ControlFileAnswer>>({});

  const currentPermission = computed(() => {
    const entries = Object.values(pendingPermissions.value);
    if (entries.length === 0) return null;
    return entries[0];
  });

  const pendingCount = computed(() => Object.keys(pendingPermissions.value).length);

  function addPermission(
    toolUseId: string,
    info: Omit<PendingPermissionInfo, 'toolUseId'>
  ) {
    pendingPermissions.value = {
      ...pendingPermissions.value,
      [toolUseId]: { toolUseId, ...info },
    };
  }

  function removePermission(toolUseId: string) {
    const { [toolUseId]: _, ...rest } = pendingPermissions.value;
    pendingPermissions.value = rest;
  }

  function $reset() {
    pendingPermissions.value = {};
    pendingPlanApproval.value = null;
    isPlanOverlayVisible.value = false;
    pendingSkillApproval.value = null;
    approvedPlans.value = {};
    pendingSignIns.value = [];
    approvedStatus.value = null;
    controlFileAnswers.value = {};
  }

  /** Removes an answered prompt and shows what the answer did: its approvedStatus after a Yes that saves no rule, `Rejected.` after No on a control-file prompt. */
  function settleAnswer(toolUseId: string, approved: boolean, savesRule: boolean) {
    const pending = pendingPermissions.value[toolUseId];
    removePermission(toolUseId);
    if (pending?.controlFile) controlFileAnswers.value = { ...controlFileAnswers.value, [toolUseId]: approved ? 'allowed' : 'rejected' };
    const allowedOnce = approved && !savesRule ? pending?.approvedStatus : undefined;
    if (allowedOnce) approvedStatus.value = allowedOnce;
    else if (pending?.controlFile && !approved) approvedStatus.value = { key: 'permission.controlFile.rejected' };
  }

  function clearApprovedStatus() {
    approvedStatus.value = null;
  }

  function setPendingPlanApproval(info: PendingPlanApproval | null) {
    pendingPlanApproval.value = info;
    isPlanOverlayVisible.value = info !== null;
  }

  function clearPendingPlanApproval() {
    pendingPlanApproval.value = null;
    isPlanOverlayVisible.value = false;
  }

  function showPlanOverlay() {
    isPlanOverlayVisible.value = true;
  }

  function hidePlanOverlay() {
    isPlanOverlayVisible.value = false;
  }

  function storePlanApproval(toolUseId: string, approvalMode: 'acceptEdits' | 'manual') {
    if (!pendingPlanApproval.value || pendingPlanApproval.value.toolUseId !== toolUseId) {
      return;
    }
    approvedPlans.value = {
      ...approvedPlans.value,
      [toolUseId]: {
        approvalMode,
      },
    };
  }

  function getApprovedPlan(toolUseId: string): ApprovedPlanInfo | null {
    return approvedPlans.value[toolUseId] ?? null;
  }

  function setPendingSkillApproval(info: PendingSkillApproval | null) {
    pendingSkillApproval.value = info;
  }

  function clearPendingSkillApproval() {
    pendingSkillApproval.value = null;
  }

  // core posts every pending prompt again on ready and views.join, so a known request id is that same wait
  function addSignIn(info: PendingSignIn) {
    if (pendingSignIns.value.some((pending) => pending.requestId === info.requestId)) return;
    pendingSignIns.value = [...pendingSignIns.value, info];
  }

  function resolveSignIn(requestId: string) {
    pendingSignIns.value = pendingSignIns.value.filter((pending) => pending.requestId !== requestId);
  }

  return {
    pendingPermissions,
    currentPermission,
    pendingCount,
    addPermission,
    removePermission,
    pendingPlanApproval,
    isPlanOverlayVisible,
    setPendingPlanApproval,
    clearPendingPlanApproval,
    showPlanOverlay,
    hidePlanOverlay,
    approvedPlans,
    storePlanApproval,
    getApprovedPlan,
    pendingSkillApproval,
    setPendingSkillApproval,
    clearPendingSkillApproval,
    pendingSignIns,
    addSignIn,
    resolveSignIn,
    approvedStatus,
    clearApprovedStatus,
    controlFileAnswers,
    settleAnswer,
    $reset,
  };
});
