import { i18n } from "@/i18n";
import { settleOverlaySteer } from "@/composables/useOverlaySteer";
import type { HandlerRegistry } from "../types";

export function createSubagentHandlers(): Partial<HandlerRegistry> {
  return {
    subagentSteered: (msg, ctx) => {
      const delivered = msg.status === "steered" || msg.status === "queued";
      if (msg.requestId) {
        ctx.refs.chatInputRef.value?.settleSteer(msg.requestId, delivered);
        settleOverlaySteer(msg.requestId, delivered);
      }
      if (delivered) {
        ctx.stores.streamingStore.addSteerChip(
          msg.message,
          {
            agentId: msg.agentId,
            ...(msg.agentType !== undefined && { agentType: msg.agentType }),
            ...(msg.description !== undefined && { description: msg.description }),
          },
          { images: msg.images },
        );
        // A team member's runner already echoes the steer into its overlay.
        if (msg.toolUseId && !msg.team) ctx.stores.subagentStore.addUserMessageToSubagent(msg.toolUseId, msg.message, msg.images);
        return;
      }
      const key = msg.status === "not-found" ? "notFound" : msg.status;
      ctx.stores.streamingStore.addViewErrorMessage(i18n.global.t(`steerCommand.${key}`));
    },

    subagentStart: (msg, ctx) => {
      ctx.stores.subagentStore.startSubagent(msg.agentId, msg.agentType, msg.toolUseId, msg.isBackground, {
        ...(msg.description !== undefined && { description: msg.description }),
        ...(msg.resumedFrom !== undefined && { resumedFrom: msg.resumedFrom }),
      });
    },

    subagentStop: (msg, ctx) => {
      ctx.stores.subagentStore.stopSubagent(msg.toolUseId, msg.agentId, msg.lastAssistantMessage);
    },

    subagentStopRejected: (msg, ctx) => {
      ctx.stores.subagentStore.clearStopRequest(msg.agentId);
    },

    subagentModelUpdate: (msg, ctx) => {
      ctx.stores.subagentStore.updateSubagentModel(msg.agentToolId, msg.model, msg.effort);
    },

    subagentTemplateUpdate: (msg, ctx) => {
      ctx.stores.subagentStore.updateSubagentTemplate(msg.agentToolId, msg.templatePath);
    },

    subagentUsageUpdate: (msg, ctx) => {
      ctx.stores.subagentStore.updateSubagentUsage(msg.agentToolId, msg.usage, msg.dollarBilled, msg.estimatedCharge);
    },

    subagentMessagesUpdate: (msg, ctx) => {
      ctx.stores.subagentStore.replaceSubagentMessages(msg.agentToolId, msg.messages);
    },

    taskStarted: (msg, ctx) => {
      if (msg.toolUseId) {
        ctx.stores.subagentStore.registerAgentTool(msg.toolUseId, {
          description: msg.description,
          ...(msg.taskType !== undefined && { subagent_type: msg.taskType }),
        });
        ctx.stores.subagentStore.resetToRunning(msg.toolUseId, msg.description, msg.isBackground);
      }
    },

    taskNotification: (msg, ctx) => {
      if (!msg.toolUseId) return;
      const { subagentStore } = ctx.stores;
      if (msg.status === "completed") {
        subagentStore.completeSubagent(msg.toolUseId);
      } else if (msg.status === "failed" || msg.status === "stopped") {
        subagentStore.failSubagent(msg.toolUseId);
      }
    },
  };
}
