import { toast } from "vue-sonner";
import { i18n } from "@/i18n";
import type { HandlerRegistry } from "../types";
import { PLAN_VERSION_DETAIL_KEY, type ToolCall } from "@shared/types/session";
import { TOOL_EDIT, TOOL_WRITE, TOOL_GENERATE_IMAGE } from "@shared/tool-names";
import { showYoloRefusal } from "@/composables/useYoloRefusal";

export function createPermissionHandlers(): Partial<HandlerRegistry> {
  return {
    // the host's policy kept YOLO off, a forged change included: the toggle shows core's state and the composer says why
    permissionModeRefused: (msg, ctx) => {
      if (msg.mode !== "dangerouslySkipPermissions" || msg.reason !== "remote-host") return;
      ctx.stores.settingsStore.setDangerouslySkipPermissions(false);
      showYoloRefusal();
    },
    requestPermission: (msg, ctx) => {
      const { streamingStore, sessionStore, subagentStore, permissionStore } = ctx.stores;
      const { owner, parentToolUseId } = msg;

      const toolCall: ToolCall = {
        id: msg.toolUseId,
        name: msg.toolName,
        input: msg.toolInput,
        status: "awaiting_approval",
        ...(msg.editLineNumber ? { metadata: { editLineNumber: msg.editLineNumber } } : {}),
      };

      if (msg.toolName === TOOL_EDIT || msg.toolName === TOOL_WRITE || msg.toolName === TOOL_GENERATE_IMAGE) {
        sessionStore.trackFileAccess(msg.toolName, msg.toolInput);
      }

      // A team agent's card lives in the team view and takes no prompt status, so its prompt marks no card.
      switch (owner.kind) {
        case "main":
          streamingStore.addToolCall({
            id: toolCall.id,
            name: toolCall.name,
            input: toolCall.input,
            ...(toolCall.metadata !== undefined && { metadata: toolCall.metadata }),
          });
          streamingStore.updateToolStatus(toolCall.id, "awaiting_approval");
          break;
        case "subagent":
          if (parentToolUseId) {
            subagentStore.addToolCallToSubagent(parentToolUseId, toolCall);
            subagentStore.updateSubagentToolStatus(toolCall.id, "awaiting_approval");
          }
          break;
        case "team":
          break;
      }

      const agentDescription = owner.kind === "subagent" && parentToolUseId ? subagentStore.getSubagentDescription(parentToolUseId) : undefined;

      // `PendingPermissionInfo` declares these optional, so an absent field is forwarded as an
      // absent key rather than an explicit undefined that a later spread could use to clobber.
      permissionStore.addPermission(msg.toolUseId, {
        owner,
        toolName: msg.toolName,
        toolInput: msg.toolInput,
        ...(msg.filePath !== undefined && { filePath: msg.filePath }),
        ...(msg.prompt !== undefined && { prompt: msg.prompt }),
        ...(msg.imageModel !== undefined && { imageModel: msg.imageModel }),
        ...(msg.patch !== undefined && { patch: msg.patch }),
        ...(msg.patchOmitted !== undefined && { patchOmitted: msg.patchOmitted }),
        ...(msg.unsavedChanges === true && { unsavedChanges: true as const }),
        ...(msg.command !== undefined && { command: msg.command }),
        ...(parentToolUseId !== undefined && { parentToolUseId }),
        ...(agentDescription !== undefined && { agentDescription }),
        ...(msg.suggestions !== undefined && { suggestions: msg.suggestions }),
        ...(msg.title !== undefined && { title: msg.title }),
        ...(msg.subtitle !== undefined && { subtitle: msg.subtitle }),
        ...(msg.facts !== undefined && { facts: msg.facts }),
        ...(msg.content !== undefined && { content: msg.content }),
        ...(msg.alwaysAllowLabel !== undefined && { alwaysAllowLabel: msg.alwaysAllowLabel }),
        ...(msg.approvedStatus !== undefined && { approvedStatus: msg.approvedStatus }),
        ...(msg.controlFile !== undefined && { controlFile: msg.controlFile }),
      });
      permissionStore.clearApprovedStatus();
    },

    permissionAutoResolved: (msg, ctx) => {
      const { permissionStore } = ctx.stores;
      const skillPrompt = permissionStore.pendingSkillApproval?.toolUseId === msg.toolUseId;
      // The prompt the user just answered is gone already, and needs no notice.
      const wasOpen = msg.toolUseId in permissionStore.pendingPermissions || skillPrompt;
      permissionStore.removePermission(msg.toolUseId);

      if (permissionStore.pendingPlanApproval?.toolUseId === msg.toolUseId) {
        permissionStore.clearPendingPlanApproval();
      }
      if (skillPrompt) {
        permissionStore.clearPendingSkillApproval();
      }

      if (msg.approvedBy && wasOpen) {
        const t = i18n.global.t;
        const approver = msg.approvedBy === "yolo" ? t("chatInput.yolo.active") : t(`chatInput.permissionModes.${msg.approvedBy}.label`);
        // One notice per approver however many prompts it closed.
        toast.info(t("toast.promptsApproved", { approver }), { id: `prompts-approved-${msg.approvedBy}` });
      }
    },

    requestQuestion: (msg, ctx) => {
      const { subagentStore, questionStore } = ctx.stores;
      const parentToolUseId = msg.parentToolUseId;
      const agentDescription = parentToolUseId ? subagentStore.getSubagentDescription(parentToolUseId) : undefined;

      questionStore.setQuestion({
        toolUseId: msg.toolUseId,
        questions: msg.questions,
        ...(parentToolUseId !== undefined && { parentToolUseId }),
        ...(agentDescription !== undefined && { agentDescription }),
      });
    },

    requestForm: (msg, ctx) => {
      const { subagentStore, formStore } = ctx.stores;
      const parentToolUseId = msg.parentToolUseId;
      const agentDescription = parentToolUseId ? subagentStore.getSubagentDescription(parentToolUseId) : undefined;

      formStore.setForm({
        toolUseId: msg.toolUseId,
        form: msg.form,
        ...(parentToolUseId !== undefined && { parentToolUseId }),
        ...(agentDescription !== undefined && { agentDescription }),
      });
    },

    requestPlanApproval: (msg, ctx) => {
      const { streamingStore, permissionStore } = ctx.stores;
      streamingStore.updateToolStatus(msg.toolUseId, "awaiting_approval");
      // The card shows the version before the result records it.
      if (msg.planVersion !== undefined) streamingStore.updateToolMetadata(msg.toolUseId, { [PLAN_VERSION_DETAIL_KEY]: msg.planVersion });
      permissionStore.setPendingPlanApproval({
        toolUseId: msg.toolUseId,
        planContent: msg.planContent,
        ...(msg.planVersion !== undefined && { planVersion: msg.planVersion }),
        ...(msg.designLink !== undefined && { designLink: msg.designLink }),
        ...(msg.designLinks !== undefined && { designLinks: msg.designLinks }),
      });
    },

    requestSkillApproval: (msg, ctx) => {
      const { streamingStore, permissionStore } = ctx.stores;
      permissionStore.setPendingSkillApproval({
        toolUseId: msg.toolUseId,
        skillName: msg.skillName,
        ...(msg.skillDescription !== undefined && { skillDescription: msg.skillDescription }),
      });
      if (msg.skillDescription) {
        streamingStore.updateToolMetadata(msg.toolUseId, {
          skillDescription: msg.skillDescription,
        });
      }
    },

    signInRequest: (msg, ctx) => {
      ctx.stores.permissionStore.addSignIn({ requestId: msg.requestId, provider: msg.provider, ...(msg.reason !== undefined ? { reason: msg.reason } : {}) });
    },

    signInResolved: (msg, ctx) => {
      ctx.stores.permissionStore.resolveSignIn(msg.requestId);
    },

    requestElicitation: (msg, ctx) => {
      ctx.stores.elicitationStore.addElicitation({
        elicitationId: msg.elicitationId,
        serverName: msg.serverName,
        message: msg.message,
        mode: msg.mode,
        ...(msg.url !== undefined ? { url: msg.url } : {}),
        ...(msg.requestedSchema !== undefined ? { requestedSchema: msg.requestedSchema } : {}),
      });
    },
  };
}
