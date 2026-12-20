import { nextTick } from "vue";
import { toast } from "vue-sonner";
import { applyLocale, i18n, localeReady, withinLocaleBound } from "@/i18n";
import { useUsageStatsStore } from "@/stores/useUsageStatsStore";
import { useBindPlanStore } from "@/stores/useBindPlanStore";
import type { PermissionMode } from "@shared/types/settings";
import { MODEL_VENDOR_NAMES } from "@shared/model-vendor";
import { accountSignsIn } from "@shared/settings-sections";
import type { HandlerRegistry } from "../types";
import { nestedTranscript } from "./nested-transcript";
import { renderText } from "@/composables/useLocalizedText";
import { chatHostAction, useChatHost } from "@/composables/useChatHost";

export function createUIHandlers(): Partial<HandlerRegistry> {
  return {
    notification: (msg) => {
      const text = renderText(msg.message);
      switch (msg.notificationType) {
        case "success":
          toast.success(text);
          break;
        case "error":
          toast.error(text);
          break;
        case "warning":
          toast.warning(text);
          break;
        default:
          toast.info(text);
      }
    },

    panelFocused: (_msg, ctx) => {
      nextTick(() => {
        ctx.refs.chatInputRef.value?.focus();
      });
    },

    ideContextUpdate: (msg, ctx) => {
      ctx.stores.uiStore.setIdeContext(msg.context);
    },

    terminalAttachmentsUpdate: (msg, ctx) => {
      ctx.stores.uiStore.setTerminalAttachments(msg.attachments, msg.refused);
      // Add to Chat is the user's action, and the host has already focused this chat's page.
      if (msg.focusComposer) void nextTick(() => ctx.refs.chatInputRef.value?.focus());
    },

    worktreeState: (msg, ctx) => {
      const { type: _type, ...state } = msg;
      ctx.stores.uiStore.worktree = state;
      ctx.stores.uiStore.placePending = false;
    },

    // The chat works where no worktree applies (an untrusted or non-git project): no worktree UI, and its place is known.
    noWorktreeState: (_msg, ctx) => {
      ctx.stores.uiStore.worktree = null;
      ctx.stores.uiStore.placePending = false;
    },

    chatChanges: (msg, ctx) => {
      ctx.stores.uiStore.chatChanges = { added: msg.added, removed: msg.removed, files: msg.files };
    },

    terminalShown: (msg, ctx) => {
      ctx.stores.uiStore.terminalShown = msg.shown;
      ctx.stores.uiStore.toggleTerminalShortcut = msg.shortcut;
    },

    languageChange: (msg) => {
      const ready = localeReady(msg.locale);
      const shown = applyLocale(msg.locale);
      return ready ? undefined : { holdUntil: withinLocaleBound(shown) };
    },

    showPlanContent: (msg, ctx) => {
      ctx.stores.planViewStore.setViewingPlan(msg.content, msg.filePath);
    },

    planFileCandidates: (msg) => {
      useBindPlanStore().setCandidates(msg.files, msg.hasPlan, msg.listFailed === true);
    },

    tokenUsageUpdate: (msg, ctx) => {
      ctx.stores.sessionStore.updateStats({
        ...(msg.inputTokens !== undefined && { contextInputTokens: msg.inputTokens }),
        ...(msg.cacheCreationTokens !== undefined && { contextCacheWriteTokens: msg.cacheCreationTokens }),
        ...(msg.cacheReadTokens !== undefined && { contextCacheReadTokens: msg.cacheReadTokens }),
      });
    },

    sessionUsage: (msg, ctx) => {
      ctx.stores.sessionStore.updateStats({ ...msg.usage, numTurns: msg.numTurns });
    },

    contextUsageSummary: (msg, ctx) => {
      ctx.stores.sessionStore.updateStats({
        contextTotalTokens: msg.totalTokens,
        contextMaxTokens: msg.maxTokens,
        contextPercentage: msg.percentage,
      });
    },

    // Core refused a send and gave it back; it lands in the composer with why.
    promptReturned: (msg, ctx) => {
      if (msg.correlationId) ctx.stores.streamingStore.removeMessageByCorrelationId(msg.correlationId);
      if (msg.content.length === 0) return;
      const composer = ctx.refs.chatInputRef.value;
      if (composer) composer.restoreQueued(msg.content);
      else ctx.stores.uiStore.returnedPrompt = [...(ctx.stores.uiStore.returnedPrompt ?? []), ...msg.content];
      // A key this computer withholds from the chat's host is fixed by that host's update, never by a sign-in or a key.
      const host = useChatHost().value;
      if (msg.account !== undefined && host?.keysWithheld?.includes(msg.account)) {
        const text = i18n.global.t("toast.promptReturned.hostNeedsUpdate", { host: host.name });
        const update = host.update !== undefined && host.update.phase !== "appOutdated";
        if (update) toast.info(text, { action: { label: i18n.global.t("settingsModal.models.hosts.update"), onClick: () => chatHostAction("switchNow") } });
        else toast.info(text);
        return;
      }
      // The title names the fix, as settings open at it: a provider's sign-in or key, else what the reason says.
      const title = msg.account
        ? i18n.global.t(accountSignsIn(msg.account) ? "toast.promptReturned.providerSignIn" : "toast.promptReturned.providerKey", { provider: MODEL_VENDOR_NAMES[msg.account] })
        : msg.credential
          ? i18n.global.t(msg.credential.needs === "signIn" ? "toast.promptReturned.providerSignIn" : "toast.promptReturned.providerKey", { provider: msg.credential.providerName })
          : i18n.global.t(`toast.promptReturned.${msg.reason}`);
      if (msg.detail) toast.info(title, { description: renderText(msg.detail) });
      else toast.info(title);
    },

    interruptRecovery: (msg, ctx) => {
      ctx.stores.streamingStore.removeMessageByCorrelationId(msg.correlationId);
      // A prompt stopped before its echo has no message to recover from, so the content comes from the host.
      const blocks = msg.contentBlocks ?? (msg.promptContent ? [{ type: "text" as const, text: msg.promptContent }] : []);
      if (blocks.length === 0) return;
      ctx.refs.chatInputRef.value?.restoreQueued(blocks);
      toast.info(i18n.global.t("toast.interrupted"));
    },

    sessionStart: () => {},

    contextUsage: (msg, ctx) => {
      ctx.stores.contextUsageStore.handleDataLoaded(msg.data, msg.reason);
    },

    subscriptionUsage: (msg, ctx) => {
      ctx.stores.subscriptionUsageStore.handleDataLoaded(msg.data);
    },

    usageStats: (msg) => {
      useUsageStatsStore().handleResult(msg);
    },

    usageStatsProgress: (msg) => {
      useUsageStatsStore().handleProgress(msg);
    },

    preCompact: () => {},

    supportedCommands: () => {},

    workspaceFiles: () => {},

    customSlashCommands: () => {},

    customAgents: () => {},

    statusUpdate: (msg, ctx) => {
      const { uiStore, settingsStore } = ctx.stores;
      // A nested agent's retry wait and wind-down are its own card's, never the main status bar's.
      if (msg.status === "windingDown") {
        nestedTranscript(ctx.stores, msg.parentToolUseId)?.setWindDown(msg.windDown);
        return;
      }
      // Only subagents queue for a slot; team members are not counted.
      if (msg.status === "queued") {
        ctx.stores.subagentStore.setSubagentQueued(msg.parentToolUseId, msg.queued);
        return;
      }
      if (msg.parentToolUseId !== undefined) {
        nestedTranscript(ctx.stores, msg.parentToolUseId)?.setRetry(msg.status === "retrying" ? { attempt: msg.attempt, maxAttempts: msg.maxAttempts } : null);
        return;
      }
      uiStore.setCompacting(msg.status === "compacting");
      if (msg.status === "retrying") {
        uiStore.setRetryStatus({ attempt: msg.attempt, maxAttempts: msg.maxAttempts });
        return;
      }
      uiStore.setRetryStatus(null);
      if (msg.permissionMode) {
        settingsStore.setPermissionMode(msg.permissionMode as PermissionMode);
      }
    },

    hookLifecycle: (msg, ctx) => {
      const { uiStore } = ctx.stores;
      if (msg.phase === "started") {
        uiStore.setHookActive(msg.hookId, msg.hookName, msg.hookEvent);
      } else if (msg.phase === "response") {
        uiStore.removeHook(msg.hookId);
      }
    },
  };
}
