import * as fs from "fs/promises";
import * as path from "path";
import { randomUUID } from "crypto";
import type { Platform } from "../../../../platform/platform";
import type { ChatSession } from "../../../chat-session";
import type { HandlerContext, HandlerDependencies, HandlerRegistry } from "../types";
import { listWorkspaceFiles } from "../../workspace-files";
import { isTimedFile, type TimedFiles } from "../../../search-walk";
import { resolveSessionFilePath } from "../../session-file-path";
import { findSessionPlanFiles } from "../../../paths";
import { findAgentFile, subagentsDir } from "../../../pi-session/agent-records";
import { piSessionDirOf } from "../../../pi-session/session-store/reading";
import { log } from "../../../logger";
import { errorTextOf, l } from "../../../l10n";
import { LocalizedError } from "../../../../shared/localized-text";
import { openMarkdownPreview } from "../../markdown-preview";
import { mentionRefusalText, resolveMention, type MentionRefusal } from "../../mention-resolver";
import { parseFileDragList } from "../../../../shared/file-drag";
import { WORKTREE_ACTIONS } from "../../../../shared/types/messages";
import { isSettingsAccountId, isSettingsSectionId } from "../../../../shared/settings-sections";
import { openAppSettingsFor } from "../../open-app-settings";
import { formatAccountsSubPage, parseAccountsSubPage } from "../../../../shared/user-models";

/** A Models & accounts sub-page from the untrusted webview, in its canonical form; anything else is dropped. */
function accountsSubPage(section: string | undefined, subPage: unknown): string | undefined {
  if (section !== "accounts" || typeof subPage !== "string") return undefined;
  const page = parseAccountsSubPage(subPage);
  return page === undefined ? undefined : formatAccountsSubPage(page);
}

function hasPathTraversal(slug: string): boolean {
  return slug.includes("..") || slug.includes("/") || slug.includes("\\");
}

const PLAN_CANDIDATE_LIMIT = 8;

/** Plan files: markdown under a `plans` folder at any depth, or with "plan" as a word of the name (`PLAN.md`, `rollout-plan.md`, `rolloutPlan.md`). */
export const PLAN_FILES: TimedFiles = { extension: ".md", folder: "plans", word: "plan" };

export function isPlanFileCandidate(relativePath: string): boolean {
  return isTimedFile(PLAN_FILES, relativePath);
}

/** The folder's plan files from the `@` autocomplete's listing (same excludes), newest first, timed by the walk process. */
async function planFileCandidates(
  host: Pick<Platform, "settings" | "walkSettings" | "trust">,
  folderPath: string,
  signal: AbortSignal,
): Promise<{ fsPath: string; relativePath: string; modifiedAt: number }[]> {
  const listed = await listWorkspaceFiles(host, folderPath, signal, { timed: PLAN_FILES });
  // only a file PLAN_FILES names has a time, and not one gone before the walk's stat
  return listed
    .flatMap(({ relativePath, modifiedAt }) => (modifiedAt === undefined ? [] : [{ fsPath: path.join(folderPath, relativePath), relativePath, modifiedAt }]))
    .sort((a, b) => b.modifiedAt - a.modifiedAt)
    .slice(0, PLAN_CANDIDATE_LIMIT);
}

export function createWorkspaceHandlers(deps: HandlerDependencies): Partial<HandlerRegistry> {
  const { postMessage, workspaceManager, historyManager, setLanguagePreference, platform } = deps;

  /** A folder list computed after the panel switched away would overwrite the new folder's list. */
  const stillOnDispatchFolder = (ctx: HandlerContext): boolean =>
    deps.getPanels().get(ctx.panelId)?.folder.key === ctx.folder.key;

  /**
   * Per panel, the plan files its last planFileCandidates listed, by issued id, and the session they were listed for;
   * bindPlanToSession reads only these. A folder switch replaces the session, which retires the ids.
   */
  const issuedPlanFiles = new Map<string, { session: ChatSession; files: Map<string, string> }>();

  /** False, issuing nothing, when the panel closed or replaced the session the listing ran for. */
  const issuePlanFiles = (ctx: HandlerContext, files: Map<string, string>): boolean => {
    const instance = deps.getPanels().get(ctx.panelId);
    if (instance?.session !== ctx.session) return false;
    if (!issuedPlanFiles.has(ctx.panelId)) {
      instance.disposables.push({ dispose: () => issuedPlanFiles.delete(ctx.panelId) });
    }
    issuedPlanFiles.set(ctx.panelId, { session: ctx.session, files });
    return true;
  };

  return {
    openSettings: (msg) => {
      if (msg.type !== "openSettings") return;
      // The webview is untrusted: the query only filters the settings editor, and only to a Damocles key.
      const query = typeof msg.query === "string" && /^damocles\.[A-Za-z0-9.]+$/.test(msg.query) ? msg.query : "damocles";
      void platform.editor.openHostSettings(query);
    },

    openAppSettings: (msg, ctx) => {
      if (msg.type !== "openAppSettings") return;
      if (msg.section !== undefined && !isSettingsSectionId(msg.section)) throw new Error("Unknown settings section");
      if (msg.account !== undefined && !isSettingsAccountId(msg.account)) throw new Error("Unknown settings account");
      if (msg.scope !== undefined && msg.scope !== "machine") throw new Error("Unknown settings scope");
      openAppSettingsFor(platform, postMessage, ctx.reply, msg.section, msg.account, msg.scope, undefined, accountsSubPage(msg.section, msg.subPage));
    },

    toggleTerminal: () => {
      platform.window.toggleTerminal();
    },

    // The header counter shows only where the host opens the review tab, so no other host is ever asked.
    openChatReview: async (msg, ctx) => {
      if (msg.type !== "openChatReview") return;
      if (msg.scope !== "chat" && msg.scope !== "turn") throw new Error("Unknown chat review scope");
      if (!platform.capabilities.chatReview) throw new Error("The host has no chat review");
      await platform.editor.showChatReview(ctx.panelId, msg.scope);
    },

    // Both come from the webview: the values are checked here, and the chat's state again where they act.
    worktreeAction: async (msg, ctx) => {
      if (msg.type !== "worktreeAction") return;
      if (!platform.capabilities.worktrees) throw new Error("The host has no worktree chats");
      if (!(WORKTREE_ACTIONS as readonly string[]).includes(msg.action)) throw new Error("Unknown worktree action");
      await deps.worktrees().action(ctx.panelId, msg.action);
    },

    chatMove: async (msg, ctx) => {
      if (msg.type !== "chatMove") return;
      if (!platform.capabilities.worktrees) throw new Error("The host has no worktree chats");
      if (msg.to !== "worktree" && msg.to !== "project") throw new Error("Unknown chat place");
      await deps.worktrees().chatMove(ctx.panelId, msg.to);
    },

    openSessionLog: async (_msg, ctx) => {
      const sessionId = ctx.session.persistenceSessionId;
      const filePath = sessionId ? await resolveSessionFilePath(ctx.folder.fsPath, sessionId) : null;
      if (!filePath) {
        void platform.notifications.info(l("No active chat to view"));
        return;
      }
      try {
        await platform.editor.openFile(filePath, { editor: "text", preview: false, panelId: ctx.panelId });
      } catch (err) {
        void platform.notifications.warn(l("Could not open the chat log: {0}", errorTextOf(err)));
      }
    },

    openAgentLog: async (msg, ctx) => {
      if (msg.type !== "openAgentLog") return;
      // agentId is webview-supplied: reject traversal at the boundary.
      if (hasPathTraversal(msg.agentId)) throw new Error("Invalid agent id");
      try {
        const sessionId = ctx.session.persistenceSessionId;
        if (!sessionId) throw new LocalizedError(l("No active chat"));
        const filePath = await findAgentFile(subagentsDir(piSessionDirOf(ctx.folder.fsPath, sessionId), sessionId), msg.agentId);
        if (!filePath) {
          void platform.notifications.info(
            l("This agent has no log file. A log is written once the agent receives its task."),
          );
          return;
        }
        await platform.editor.openFile(filePath, { editor: "text", preview: false, panelId: ctx.panelId });
      } catch (err) {
        void platform.notifications.warn(l("Could not open the agent log: {0}", errorTextOf(err)));
      }
    },

    openSessionPlan: async (_msg, ctx) => {
      const sessionId = ctx.session.persistenceSessionId;
      if (!sessionId) {
        void platform.notifications.info(l("No active chat"));
        return;
      }

      // Match by the session's stable plan-id suffix rather than recomputing the slug, so a plan bound
      // before the session's first message (when the slug was still the empty fallback) is still found.
      const planPath = (await findSessionPlanFiles(sessionId))[0] ?? null;

      if (!planPath) {
        void platform.notifications.info(l("No plan exists for this chat"));
        return;
      }

      try {
        const content = await fs.readFile(planPath, "utf-8");
        postMessage(ctx.reply, { type: "showPlanContent", content, filePath: planPath });
      } catch (err) {
        log("[MessageRouter] Error reading plan file:", err);
        void platform.notifications.info(l("No plan exists for this chat"));
      }
    },

    // Every request is answered, or the overlay never leaves its loading state.
    requestPlanFileCandidates: async (_msg, ctx) => {
      let hasPlan = false;
      let files: Awaited<ReturnType<typeof planFileCandidates>>;
      const instance = deps.getPanels().get(ctx.panelId);
      const signalOf = (): AbortSignal => (instance ? workspaceManager.listingSignal(instance, ctx.folder) : AbortSignal.abort());
      let signal = signalOf();
      // a listing relistWorkspaceFiles stopped lists again under its fresh signal; a closed or moved panel's stays aborted
      const listPlans = async (): Promise<typeof files> => {
        for (;;) {
          try {
            const found = await planFileCandidates(platform, ctx.folder.fsPath, signal);
            if (!signal.aborted) return found;
          } catch (err) {
            if (!signal.aborted) throw err;
          }
          const next = signalOf();
          if (next.aborted) throw new Error("Operation aborted");
          signal = next;
        }
      };
      try {
        hasPlan = (await ctx.session.getActivePlanFilePath()) !== null;
        files = await listPlans();
      } catch (err) {
        // the panel closed or left the folder: as for a replaced session, nothing is issued
        if (signal.aborted) {
          postMessage(ctx.reply, { type: "planFileCandidates", files: [], hasPlan: false });
          return;
        }
        log("[MessageRouter] Listing plan files in %s failed: %O", ctx.folder.fsPath, err);
        issuePlanFiles(ctx, new Map());
        postMessage(ctx.reply, { type: "planFileCandidates", files: [], hasPlan, listFailed: true });
        return;
      }
      const issued = new Map<string, string>();
      const listed = files.map((file) => {
        const id = randomUUID();
        issued.set(id, file.fsPath);
        return { id, relativePath: file.relativePath, modifiedAt: file.modifiedAt };
      });
      if (!issuePlanFiles(ctx, issued)) {
        postMessage(ctx.reply, { type: "planFileCandidates", files: [], hasPlan: false });
        return;
      }
      postMessage(ctx.reply, { type: "planFileCandidates", files: listed, hasPlan });
    },

    bindPlanToSession: async (msg, ctx) => {
      if (msg.type !== "bindPlanToSession") return;
      const sessionId = ctx.session.persistenceSessionId;
      if (!sessionId) {
        void platform.notifications.info(l("No active chat"));
        return;
      }

      let selectedPath: string;
      if (msg.candidateId === undefined) {
        const picked = await platform.dialogs.pickFile({
          filters: { Markdown: ["md"] },
          title: l("Select Plan File to Inject"),
          defaultPath: ctx.folder.fsPath,
        });
        if (!picked) return;
        selectedPath = picked;
      } else {
        const entry = issuedPlanFiles.get(ctx.panelId);
        const issued = entry?.session === ctx.session ? entry.files.get(msg.candidateId) : undefined;
        if (!issued) {
          log("[MessageRouter] Refusing to bind plan candidate %s, which this panel's last list for this session did not issue", msg.candidateId);
          return;
        }
        selectedPath = issued;
      }

      // Overwrite the session's EXISTING plan file in place when one is already bound (matched on the
      // stable `-<id8>` suffix, the same resolver consumers read), so binding again never leaves an
      // orphan under a drifted slug. A never-bound session gets the deterministic fresh path.
      const planFilePath = (await ctx.session.getActivePlanFilePath()) ?? ctx.session.getPlanFilePath();

      try {
        const content = await fs.readFile(selectedPath, "utf-8");
        await fs.mkdir(path.dirname(planFilePath), { recursive: true });
        await fs.writeFile(planFilePath, content);

        postMessage(ctx.reply, {
          type: "notification",
          message: l("Plan file updated: {0}", planFilePath),
          notificationType: "info",
        });
        log("[MessageRouter] Injected plan from %s to %s", selectedPath, planFilePath);
      } catch (err) {
        log("[MessageRouter] Error injecting plan:", err);
        void platform.notifications.error(
          l("Failed to inject plan: {0}", errorTextOf(err))
        );
      }
    },

    requestContextUsage: async (_msg, ctx) => {
      await ctx.session.requestContextUsage();
    },

    requestContextInjection: async (msg, ctx) => {
      if (msg.type !== "requestContextInjection") return;
      if (!Number.isInteger(msg.promptIndex) || msg.promptIndex < 0) return;
      const memoryData = await ctx.session.getMemoryInjection(msg.promptIndex) ?? null;
      postMessage(ctx.reply, { type: "contextInjectionLoaded", promptIndex: msg.promptIndex, memoryData });
    },

    // Files dropped on the composer name a project and relative paths; core confines each (mention-resolver.ts). They resolve
    // one by one so the mentions land in drop order, and the files refused for one reason share one warning.
    mentionDropped: async (msg, ctx) => {
      if (msg.type !== "mentionDropped") return;
      const dropped = parseFileDragList(msg.projectKey, msg.relativePaths);
      if (!dropped) throw new Error("Malformed file drop");
      const instance = deps.getPanels().get(ctx.panelId);
      const mentionDeps = { folders: deps.folderRegistry, confinement: platform.confinement, trust: platform.trust };
      const folder = (instance?.folder ?? ctx.folder).fsPath;
      const refused = new Map<MentionRefusal, string[]>();
      for (const relativePath of dropped.relativePaths) {
        const resolved = await resolveMention(mentionDeps, { projectKey: dropped.projectKey, relativePath }, folder);
        if (resolved.ok) {
          postMessage(ctx.reply, { type: "insertMention", path: resolved.path, display: resolved.display });
          continue;
        }
        if (resolved.reason === "failed") log("[Mention] could not read %s", relativePath);
        // both read the same to the user, so they share one warning
        const reason = resolved.reason === "outsideProject" ? "outsideChat" : resolved.reason;
        const files = refused.get(reason);
        if (files) files.push(relativePath);
        else refused.set(reason, [relativePath]);
      }
      for (const [reason, files] of refused) void platform.notifications.warn(mentionRefusalText(reason, files));
    },

    requestWorkspaceFiles: async (_msg, ctx) => {
      const instance = deps.getPanels().get(ctx.panelId);
      if (!instance) return;
      const message = await workspaceManager.workspaceFilesMessage(instance, ctx.folder);
      if (message && stillOnDispatchFolder(ctx)) postMessage(ctx.reply, message);
    },

    openFile: async (msg, ctx) => {
      if (msg.type !== "openFile") return;
      await workspaceManager.handleOpenFile(ctx.panelId, msg.filePath, msg.line, ctx.folder);
    },

    openSystemPrompt: async (_msg, ctx) => {
      const prompt = await ctx.session.getSystemPromptText();
      if (!prompt) {
        void platform.notifications.info(l("The system prompt isn't available yet. Send a message first."));
        return;
      }
      await openMarkdownPreview(platform, "system-prompt", prompt, ctx.panelId);
    },

    openMcpToolInfo: async (msg, ctx) => {
      if (msg.type !== "openMcpToolInfo") return;
      const markdown = ctx.session.getMcpToolInfoMarkdown(msg.piName);
      if (!markdown) {
        void platform.notifications.info(l("Tool information isn't available for \"{0}\".", msg.piName));
        return;
      }
      await openMarkdownPreview(platform, msg.piName, markdown, ctx.panelId);
    },

    openRewindDiff: async (msg, ctx) => {
      if (msg.type !== "openRewindDiff") return;
      const sessionId = ctx.session.currentSessionId;
      // A design chat's checkpoints capture its design folder, which lies outside the panel folder (PD-39).
      const designFolder = ctx.session.design.role() ? ctx.session.checkpointFolder() : undefined;
      const sanitizedPath = designFolder !== undefined
        ? workspaceManager.resolveFileWithin(msg.filePath, designFolder)
        : workspaceManager.resolveWorkspaceFilePath(msg.filePath, ctx.folder);
      if (!sanitizedPath) {
        log("[MessageRouter] Rejecting rewind diff for a path outside the checkpointed folder:", msg.filePath);
        return;
      }
      if (!sessionId) {
        await workspaceManager.handleOpenFile(ctx.panelId, sanitizedPath, undefined, ctx.folder);
        return;
      }
      try {
        const beforeContent = await historyManager.getFileCheckpointContent(
          ctx.folder.fsPath,
          sessionId,
          msg.userMessageId,
          sanitizedPath,
          ctx.session.checkpointFolder(),
        );
        if (beforeContent === null) {
          await workspaceManager.handleOpenFile(ctx.panelId, sanitizedPath, undefined, ctx.folder);
          return;
        }
        await workspaceManager.showRewindDiff(sanitizedPath, beforeContent, ctx.panelId);
      } catch (err) {
        log("[MessageRouter] Error opening rewind diff:", err);
        await workspaceManager.handleOpenFile(ctx.panelId, sanitizedPath, undefined, ctx.folder);
      }
    },

    openExternalUrl: async (msg) => {
      if (msg.type !== "openExternalUrl") return;
      await platform.shell.openExternal(msg.url);
    },

    requestCustomSlashCommands: async (_msg, ctx) => {
      const message = await workspaceManager.customSlashCommandsMessage(ctx.folder);
      if (stillOnDispatchFolder(ctx)) postMessage(ctx.reply, message);
    },

    requestSteerTargets: (_msg, ctx) => {
      postMessage(ctx.reply, { type: "steerTargets", agents: ctx.session.listSteerTargets() });
    },

    requestCustomAgents: async (_msg, ctx) => {
      await workspaceManager.sendCustomAgents(ctx.reply);
    },

    setLanguagePreference: async (msg) => {
      if (msg.type !== "setLanguagePreference") return;
      await setLanguagePreference(msg.locale);
    },

    stopSubagent: (msg, ctx) => {
      if (msg.type !== "stopSubagent") return;
      // The stopped run's own completion resolves the card and the task, so a stop that landed posts nothing here.
      if (ctx.session.stopSubagent(msg.agentId)) return;
      // A late click: the agent had already finished, and nothing else clears the webview's "Stopping..." state.
      postMessage(ctx.reply, { type: "subagentStopRejected", agentId: msg.agentId });
    },

    steerAgent: async (msg, ctx) => {
      if (msg.type !== "steerAgent") return;
      await ctx.session.steerTarget(msg.agentId, msg.message, msg.images, msg.requestId);
    },

  };
}
