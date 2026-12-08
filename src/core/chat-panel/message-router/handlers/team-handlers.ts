import { log } from '../../../logger';
import { loadTeamFromHistory, loadAgentConversation, loadAgentAttempts, findTeamIdByToolUse } from '../../../team/history';
import type { HandlerDependencies, HandlerRegistry } from "../types";
import type { ChatSession } from '../../../chat-session';
import type { TeamState } from '../../../../shared/types/team';

export function createTeamHandlers(deps: HandlerDependencies): Partial<HandlerRegistry> {
  const { postMessage } = deps;

  // The team running in this panel is read from its runner: its event log has no end yet.
  const loadTeam = async (session: ChatSession, cwd: string, sessionId: string, teamId: string): Promise<TeamState | null> =>
    session.teamService?.liveTeamState(teamId) ?? await loadTeamFromHistory(cwd, sessionId, teamId);

  return {
    requestTeamData: async (msg, ctx) => {
      if (msg.type !== "requestTeamData") return;
      const sessionId = ctx.session.persistenceSessionId;
      if (!sessionId) return;
      try {
        const team = await loadTeam(ctx.session, ctx.folder.fsPath, sessionId, msg.teamId);
        if (team) postMessage(ctx.reply, { type: "teamStarted", team });
      } catch (err) {
        console.error('[TeamHandlers] Failed to load team data:', err);
      }
    },

    requestTeamDataByToolUse: async (msg, ctx) => {
      if (msg.type !== "requestTeamDataByToolUse") return;
      const sessionId = ctx.session.persistenceSessionId;
      if (!sessionId) return;
      try {
        const live = ctx.session.liveConversation();
        const teamId = await findTeamIdByToolUse(ctx.folder.fsPath, sessionId, msg.toolUseId, live?.sessionId === sessionId ? live.branch : undefined);
        if (!teamId) return;
        const team = await loadTeam(ctx.session, ctx.folder.fsPath, sessionId, teamId);
        if (team) postMessage(ctx.reply, { type: "teamStarted", team });
      } catch (err) {
        log('[TeamHandlers] Failed to load team by toolUseId %s: %O', msg.toolUseId, err);
      }
    },

    cancelTeamAgent: async (msg, ctx) => {
      if (msg.type !== "cancelTeamAgent") return;
      if (!ctx.session.teamService) {
        log('[TeamHandlers] cancelTeamAgent ignored: team service unavailable on panel %s', ctx.panelId);
        return;
      }
      try {
        ctx.session.teamService.cancelAgent(msg.teamId, msg.agentId);
      } catch (err) {
        console.error('[TeamHandlers] Failed to cancel agent:', err);
      }
    },

    cancelTeam: (msg, ctx) => {
      if (msg.type !== "cancelTeam") return;
      // The team's own completion reports a stop that landed; a late click is answered so "Stopping..." clears.
      if (ctx.session.teamService?.stopTeam(msg.teamId)) return;
      postMessage(ctx.reply, { type: "teamCancelRejected", teamId: msg.teamId });
    },

    requestTeamAgentData: async (msg, ctx) => {
      if (msg.type !== "requestTeamAgentData") return;
      const sessionId = ctx.session.persistenceSessionId;
      try {
        // A running member's file is still being written, and its open message and running calls are in no file.
        const live = ctx.session.teamService?.liveMember(msg.teamId, msg.agentId);
        if (live && sessionId) {
          const earlier = await loadAgentAttempts(ctx.folder.fsPath, sessionId, msg.teamId, msg.agentId, live.attempt);
          // Read and posted in one synchronous step, so every later live message follows the transcript.
          const now = live.read();
          if (now) {
            postMessage(ctx.reply, { type: "teamAgentDataLoaded", teamId: msg.teamId, agentId: msg.agentId, messages: [...earlier, ...now.messages], ...(now.streaming ? { streaming: now.streaming } : {}) });
            for (const { toolUseId, metadata } of now.decided) {
              postMessage(ctx.reply, { type: "teamAgentToolMetadata", teamId: msg.teamId, agentId: msg.agentId, toolUseId, metadata });
            }
            for (const { toolUseId, output, outputTruncated } of now.outputs) {
              postMessage(ctx.reply, { type: "teamAgentToolProgress", teamId: msg.teamId, agentId: msg.agentId, toolUseId, output, outputTruncated });
            }
            for (const result of now.results) postMessage(ctx.reply, result);
            return;
          }
        }
        const messages = sessionId
          ? await loadAgentConversation(ctx.folder.fsPath, sessionId, msg.teamId, msg.agentId)
          : [];
        postMessage(ctx.reply, { type: "teamAgentDataLoaded", teamId: msg.teamId, agentId: msg.agentId, messages });
      } catch {
        postMessage(ctx.reply, { type: "teamAgentDataLoaded", teamId: msg.teamId, agentId: msg.agentId, messages: [] });
      }
    },
  };
}
