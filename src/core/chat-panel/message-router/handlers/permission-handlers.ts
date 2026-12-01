import * as fs from "fs/promises";
import * as path from "path";
import type { HandlerDependencies, HandlerRegistry } from "../types";
import { resolveSessionFilePath } from "../../session-file-path";
import { buildPlanImplementationMessage } from "../utils";
import { syncPermissionRulesToSettings } from "../../settings-manager/utils";
import { computePlanFilePath } from "../../../paths";
import { log } from "../../../logger";
import { l } from "../../../l10n";
import { MAX_PROMPT_ANSWER_CHARS } from "../../../../shared/types/constants";

/** A prompt answer's free text: absent, or a string no longer than its input lets the user type. */
function isAnswerText(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= MAX_PROMPT_ANSWER_CHARS);
}

/** Write the approved plan to a session's deterministic plan path, creating the plans dir if needed. */
async function writePlanFile(planFilePath: string, planContent: string): Promise<void> {
  await fs.mkdir(path.dirname(planFilePath), { recursive: true });
  await fs.writeFile(planFilePath, planContent);
}

/** Shown to the user and fed back to the model when a clear-context approval finds no plan file to hand
 *  off (a should-be-unreachable state, since ExitPlanMode is blocked when no plan file exists). Single
 *  source so the user toast and the model feedback can't drift. */
const PLAN_FILE_UNAVAILABLE_MESSAGE = "The plan file is no longer available. Run the plan again.";

export function createPermissionHandlers(deps: HandlerDependencies): Partial<HandlerRegistry> {
  const { postMessage, settingsManager, platform } = deps;

  return {
    // runs as the clicking view's client (the panel message's actor), which the turn re-pins to
    continueWithMySignIn: (msg, ctx) => {
      if (msg.type !== "continueWithMySignIn" || typeof msg.requestId !== "string") return;
      ctx.permissionHandler.continueWithSignIn(msg.requestId);
    },
    approveEdit: async (msg, ctx) => {
      if (msg.type !== "approveEdit" || !isAnswerText(msg.customMessage)) return;

      // Settled first, so a failed rule write cannot strand the tool call, and a click that matches no
      // pending approval (one answered from a panel that has since switched folder) saves nothing.
      const settled = await ctx.permissionHandler.resolveApproval(msg.toolUseId, msg.approved, {
        ...(msg.customMessage !== undefined ? { customMessage: msg.customMessage } : {}),
        ...(msg.updatedPermissions?.length ? { updatedPermissions: msg.updatedPermissions } : {}),
      });
      if (settled?.savesRules && msg.updatedPermissions?.length) {
        const saving = syncPermissionRulesToSettings(msg.updatedPermissions, settled.workspacePath);
        // before this handler yields: the approved call already runs, and its turn's next call must see the rule
        ctx.permissionHandler.savingPermissionRules(saving);
        const failures = await saving;
        for (const failure of failures) void platform.notifications.warn(failure);
      }
    },

    answerQuestion: (msg, ctx) => {
      if (msg.type !== "answerQuestion") return;
      ctx.permissionHandler.resolveQuestion(msg.toolUseId, msg.answers, msg.annotations);
    },

    answerForm: (msg, ctx) => {
      if (msg.type !== "answerForm") return;
      // Forwards the in-process form answer (values keyed by field.id, or null on cancel) to FormManager.
      // The `values` payload is never logged here or in the message-router core (it logs only message.type).
      ctx.permissionHandler.resolveForm(msg.toolUseId, msg.values);
    },

    approvePlan: async (msg, ctx) => {
      if (msg.type !== "approvePlan") return;

      if (msg.clearContext && msg.approved) {
        // The plan file on disk is the single source of truth — read it (captured before the swap) and
        // hand the FULL plan to the continuation session. The planning session's own plan file already
        // holds the full plan (block-on-no-file guarantees it exists), so it is never overwritten here.
        // This is the SECOND read of the plan file (the first was at overlay-render time in
        // PlanManager.handleExitPlanMode). Re-reading here is deliberate: it picks up any edit the user
        // made to the plan file while the approval overlay was open. Safe because the agent is paused on
        // the pending ExitPlanMode approval between the two reads, so no turn can mutate the file.
        const fullPlan = await ctx.session.getPlanContent();
        if (!fullPlan) {
          // Should be unreachable (ExitPlanMode is blocked when no plan file exists). Never persist empty
          // content: skip the swap and tell the user to re-run the plan.
          log("[approvePlan] clear-context: getPlanContent returned null; skipping swap");
          ctx.permissionHandler.resolvePlanApproval(msg.toolUseId, false, {
            feedback: PLAN_FILE_UNAVAILABLE_MESSAGE,
          });
          void platform.notifications.info(l(PLAN_FILE_UNAVAILABLE_MESSAGE));
          return;
        }

        ctx.permissionHandler.resolvePlanApproval(msg.toolUseId, false, {
          feedback: "User chose to clear context and start fresh",
        });

        const persistenceId = ctx.session.persistenceSessionId;
        const transcriptPath = persistenceId
          ? await resolveSessionFilePath(ctx.folder.fsPath, persistenceId)
          : null;

        const newMessage = buildPlanImplementationMessage(fullPlan, transcriptPath);
        const correlationId = `plan-impl-${Date.now()}`;

        await settingsManager.handleSetPermissionMode(ctx.session, ctx.permissionHandler, "acceptEdits");
        await settingsManager.sendCurrentSettings(ctx.host, ctx.permissionHandler, ctx.folder);
        settingsManager.sendModelForPanel(ctx.host, ctx.panelId);

        ctx.session.clear();
        // After the clear, whose returned queue the webview can only put back while the old conversation is still on screen.
        postMessage(ctx.host, {
          type: "sessionCleared",
          pendingMessage: { content: newMessage, correlationId },
        });
        // Wait only for the session swap (NOT the whole implementation turn), then write the continuation
        // plan file immediately — so "view session plan" works the moment the new session is created, not
        // only after streaming finishes. `newMessage` is the continuation's first user message, so its path
        // equals resolvePlanFilePath(metadata.id, metadata.preview); compute it directly (the branch isn't
        // committed yet at this point, so getPlanFilePath would still slug to `plan`).
        await ctx.session.whenReplaced();
        const continuationId = ctx.session.currentSessionId;
        if (continuationId) {
          await writePlanFile(computePlanFilePath(continuationId, newMessage), fullPlan);
        }

        const outcome = await ctx.session.sendMessage(newMessage, continuationId ?? undefined, correlationId);
        if (outcome === "busy") {
          // The clear's pending message raised every view's spinner; a turn already running owns it.
          if (!ctx.session.turnRunning) postMessage(ctx.host, { type: "processing", isProcessing: false });
          // The plan's message is core's own, so only what the user typed goes back; every view drops the pending echo.
          postMessage(ctx.host, { type: "promptReturned", content: [], reason: "sendInProgress", correlationId });
          const notice = l("The approved plan was not sent, because this chat started working on something else first.");
          const feedback = msg.feedback?.trim();
          if (feedback) postMessage(ctx.reply, { type: "promptReturned", content: [{ type: "text", text: feedback }], reason: "sendInProgress", detail: notice });
          else postMessage(ctx.reply, { type: "notification", message: notice, notificationType: "warning" });
        }

        return;
      }

      ctx.permissionHandler.resolvePlanApproval(msg.toolUseId, msg.approved, {
        ...(msg.approvalMode !== undefined ? { approvalMode: msg.approvalMode } : {}),
        ...(msg.feedback !== undefined ? { feedback: msg.feedback } : {}),
      });

      // The model's plan file already holds the full plan (it is the authoritative source); nothing to
      // write on normal approve.

      if (msg.approved && msg.approvalMode) {
        const newMode = msg.approvalMode === "acceptEdits" ? "acceptEdits" : "default";
        await settingsManager.handleSetPermissionMode(ctx.session, ctx.permissionHandler, newMode);
        await settingsManager.sendCurrentSettings(ctx.host, ctx.permissionHandler, ctx.folder);
      }
    },

    approveSkill: (msg, ctx) => {
      if (msg.type !== "approveSkill") return;
      ctx.permissionHandler.resolveSkillApproval(msg.toolUseId, msg.approved, {
        ...(msg.approvalMode !== undefined ? { approvalMode: msg.approvalMode } : {}),
        ...(msg.customMessage !== undefined ? { customMessage: msg.customMessage } : {}),
      });
    },

    answerElicitation: (msg, ctx) => {
      if (msg.type !== "answerElicitation") return;
      ctx.permissionHandler.resolveElicitation(msg.elicitationId, {
        action: msg.action,
        ...(msg.content !== undefined ? { content: msg.content } : {}),
      });
    },

    resolveDesignVersionDecision: (msg, ctx) => {
      if (msg.type !== "resolveDesignVersionDecision" || typeof msg.promptId !== "string") return;
      if (msg.choice !== "replan" && msg.choice !== "finishFirst") return;
      ctx.permissionHandler.resolveDesignVersionDecision(msg.promptId, msg.choice);
    },

    resolveDesignApproval: (msg, ctx) => {
      if (msg.type !== "resolveDesignApproval" || typeof msg.promptId !== "string") return;
      if (msg.choice !== "approve" && msg.choice !== "changes" && msg.choice !== "stop") return;
      if (!isAnswerText(msg.feedback)) return;
      ctx.permissionHandler.resolveDesignApproval(msg.promptId, msg.choice, msg.feedback);
    },

    resolveThemeChange: (msg, ctx) => {
      if (msg.type !== "resolveThemeChange" || typeof msg.promptId !== "string") return;
      if (msg.choice !== "apply" && msg.choice !== "discard" && msg.choice !== "change") return;
      if (!isAnswerText(msg.note)) return;
      ctx.permissionHandler.resolveThemeChange(msg.promptId, msg.choice, msg.note);
    },

    setThemeShowInWindow: (msg, ctx) => {
      if (msg.type !== "setThemeShowInWindow" || typeof msg.promptId !== "string" || typeof msg.on !== "boolean") return;
      ctx.permissionHandler.setThemeShowInWindow(msg.promptId, msg.on);
    },

    resolveThemeScreenshot: (msg, ctx) => {
      if (msg.type !== "resolveThemeScreenshot" || typeof msg.promptId !== "string") return;
      if (msg.choice !== "allow" && msg.choice !== "allowChat" && msg.choice !== "deny") return;
      ctx.permissionHandler.resolveThemeScreenshot(msg.promptId, msg.choice);
    },

    revokeThemeScreenshotGrant: (msg, ctx) => {
      if (msg.type !== "revokeThemeScreenshotGrant") return;
      ctx.permissionHandler.revokeScreenshotGrant();
    },

    resolveThemeInstall: (msg, ctx) => {
      if (msg.type !== "resolveThemeInstall" || typeof msg.promptId !== "string") return;
      if (msg.choice === "cancel") {
        ctx.permissionHandler.resolveThemeInstall(msg.promptId, { choice: "cancel" });
        return;
      }
      if (msg.choice !== "install" || typeof msg.useArrangement !== "boolean") return;
      if (msg.onClash !== undefined && msg.onClash !== "keepBoth" && msg.onClash !== "replace") return;
      ctx.permissionHandler.resolveThemeInstall(msg.promptId, { choice: "install", ...(msg.onClash !== undefined ? { onClash: msg.onClash } : {}), useArrangement: msg.useArrangement });
    },

    allowThemeInstallFlash: (msg, ctx) => {
      if (msg.type !== "allowThemeInstallFlash" || typeof msg.promptId !== "string" || typeof msg.installId !== "string" || typeof msg.sha256 !== "string") return;
      ctx.permissionHandler.allowThemeInstallFlash(msg.promptId, msg.sha256);
    },

    extensionUiResponse: (msg, ctx) => {
      if (msg.type !== "extensionUiResponse") return;
      // A settings view answers only the host prompts redirected to it, never a PiSession dialog.
      if (deps.webviewPrompts.handleResponse(ctx.panelId, msg.requestId, msg.value, ctx.view) || ctx.view) return;
      // Bridges a pi-extension `ctx.ui.*` dialog answer back to the per-session UI context (US-026).
      ctx.session.resolveExtensionUiResponse?.(msg.requestId, msg.value);
    },
  };
}
