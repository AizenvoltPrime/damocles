import { toast } from "vue-sonner";
import { i18n } from "@/i18n";
import type { ExtensionToWebviewMessage } from "@shared/types/messages";
import type { HandlerRegistry } from "../types";
import { convertHistoryTools, toUserContentBlocks } from "../utils";
import { TOOL_AGENT, TEAM_CREATE_TOOL, TEAM_RESUME_TOOL } from "@shared/tool-names";
import { isImageBlock } from "@shared/types/content";
import { countReplayItem } from "@/utils/perf";
import { buildMessage, buildSteerChip, buildUserMessage } from "@/stores/useStreamingStore";
import { renderText } from "@/composables/useLocalizedText";
import { ranInput } from "@/utils/hook-input";

/** These append through the streaming store's replay queue; the dispatcher flushes it before any other type. */
export const QUEUED_REPLAY_TYPES: ReadonlySet<ExtensionToWebviewMessage["type"]> = new Set(["userReplay", "assistantReplay", "errorReplay"]);

export function createHistoryHandlers(): Partial<HandlerRegistry> {
  return {
    userReplay: (msg, ctx) => {
      countReplayItem();
      if (msg.steerTarget) {
        ctx.stores.streamingStore.queueReplayMessage(buildSteerChip(msg.content, msg.steerTarget, {
          promptIndex: msg.promptIndex,
          isReplay: true,
          images: msg.contentBlocks?.filter(isImageBlock),
          timestamp: msg.timestamp,
        }));
        return;
      }
      ctx.stores.streamingStore.queueReplayMessage(buildUserMessage(
        toUserContentBlocks(msg.contentBlocks) ?? msg.content,
        true,
        msg.sdkMessageId,
        msg.isInjected,
        undefined,
        msg.promptIndex,
        msg.isMidStream,
        undefined,
        msg.terminalAttachments,
        msg.timestamp,
        { designMarkup: msg.designMarkup, designReferences: msg.designReferences },
      ));
    },

    assistantReplay: (msg, ctx) => {
      countReplayItem();
      const { streamingStore, subagentStore, teamStore } = ctx.stores;

      if (msg.tools) {
        for (const tool of msg.tools) {
          if (tool.name === TOOL_AGENT) {
            subagentStore.restoreSubagentFromHistory(tool);
          }
          if (tool.name === TEAM_CREATE_TOOL) {
            teamStore.registerTeamFromTool(
              tool.id,
              ranInput(tool) as { title?: string; agents?: Array<{ name: string; role: string }> },
              tool.live ? undefined : {
                status: tool.isError ? 'failed' : tool.result ? 'completed' : 'cancelled',
                ...(tool.result !== undefined && { result: tool.result }),
              },
            );
            // registerTeamFromTool only has the create_team input (title + roster). Pull the full
            // persisted team (per-agent models, tokens, tool counts, aggregate stats) so the historical
            // card matches a freshly-run one instead of showing zeros until the overlay is opened.
            ctx.bridge.postMessage({ type: 'requestTeamDataByToolUse', toolUseId: tool.id });
          }
          // The host resolves a resume call to its team through the call's invocation entry.
          if (tool.name === TEAM_RESUME_TOOL && !tool.isError) {
            ctx.bridge.postMessage({ type: 'requestTeamDataByToolUse', toolUseId: tool.id });
          }
        }
      }

      const toolCalls = convertHistoryTools(msg.tools);
      streamingStore.queueReplayMessage(buildMessage({
        role: "assistant",
        content: msg.content,
        ...(msg.thinking !== undefined && { thinking: msg.thinking }),
        ...(toolCalls !== undefined && { toolCalls }),
        ...(msg.contentBlocks !== undefined && { contentBlocks: msg.contentBlocks }),
        ...(msg.effort !== undefined && { effort: msg.effort }),
        timestamp: Date.now(),
        isReplay: true,
      }));
    },

    errorReplay: (msg, ctx) => {
      ctx.stores.streamingStore.queueReplayMessage(buildMessage({
        role: "error",
        content: "",
        error: msg.content,
        ...(msg.authFailure ? { authFailure: msg.authFailure } : {}),
        timestamp: Date.now(),
        isReplay: true,
      }));
    },

    checkpointInfo: (msg, ctx) => {
      ctx.stores.sessionStore.setCheckpointMessages(msg.userMessageIds);
    },

    rewindHistory: (msg, ctx) => {
      ctx.stores.uiStore.setRewindHistory(msg.prompts, msg.restorePoints, msg.canFork);
    },

    skippedFiles: (msg, ctx) => {
      ctx.stores.uiStore.setSkippedFiles(msg.target, msg.files);
    },

    rewindUndone: () => {
      toast.success(i18n.global.t("toast.rewindUndone"));
    },

    rewindComplete: (msg) => {
      if (msg.option === "code-only") {
        toast.success(i18n.global.t("toast.rewindFiles"));
      }
    },

    rewindError: (msg) => {
      toast.error(i18n.global.t("toast.rewindFailed", { message: renderText(msg.message) }));
    },

    compactBoundary: (msg, ctx) => {
      const { sessionStore, streamingStore } = ctx.stores;

      if (!msg.isHistorical) {
        sessionStore.clearCompactMarkers();
      }
      const compactMessage = [...streamingStore.messages]
        .reverse()
        .find((m) => m.role === "user" && m.content.trim().toLowerCase().startsWith("/compact"));
      const cutoffTimestamp = compactMessage?.timestamp;
      sessionStore.addCompactMarker(msg.trigger, msg.preTokens, msg.postTokens, msg.summary, msg.timestamp, cutoffTimestamp, msg.entryId, msg.billedTokens, msg.billedCost);
    },

    cacheMissNotice: (msg, ctx) => {
      ctx.stores.sessionStore.addCacheMissNotice(msg.missedTokens, msg.missedCost, msg.idleMs, msg.modelChanged, msg.timestamp);
    },

    compactionAborted: (msg, ctx) => {
      ctx.stores.sessionStore.addCompactionAbortedNotice(msg.trigger, msg.willRetry, msg.timestamp, msg.errorMessage);
    },

    thinkingDroppedNotice: (msg, ctx) => {
      ctx.stores.sessionStore.addThinkingDroppedNotice(msg.provider, msg.count, msg.reasons, msg.timestamp);
    },

    // Replayed messages are appended before any other type is handled, so the last one is the message the warm followed.
    cacheWarmingNotice: (msg, ctx) => {
      const { sessionStore, streamingStore } = ctx.stores;
      sessionStore.addCacheWarmingNotice(msg.cost, msg.note, msg.timestamp, streamingStore.messages.at(-1)?.id ?? null);
    },

    compactSummary: (msg, ctx) => {
      const { sessionStore, streamingStore } = ctx.stores;
      const markers = sessionStore.compactMarkers;
      const lastMarker = markers.length > 0 ? markers[markers.length - 1] : null;
      if (lastMarker) {
        // The summary is the only point a compaction removes messages, so the notices anchored to them go here.
        const cutoff = lastMarker.messageCutoffTimestamp ?? lastMarker.timestamp;
        streamingStore.truncateMessagesBeforeTimestamp(cutoff);
        sessionStore.dropTruncatedNotices(cutoff);
      }
      sessionStore.updateLastCompactMarkerSummary(msg.summary);
    },

    promptHistory: () => {},

    promptHistoryPush: () => {},
  };
}
