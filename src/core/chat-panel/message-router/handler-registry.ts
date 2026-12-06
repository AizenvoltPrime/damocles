import type { HandlerDependencies, HandlerRegistry, ViewHandlerRegistry } from "./types";
import { createChatHandlers } from "./handlers/chat-handlers";
import { createPermissionHandlers } from "./handlers/permission-handlers";
import { createSettingsHandlers } from "./handlers/settings-handlers";
import { createSessionHandlers } from "./handlers/session-handlers";
import { createHistoryHandlers } from "./handlers/history-handlers";
import { createWorkspaceHandlers } from "./handlers/workspace-handlers";
import { createModelHandlers } from "./handlers/model-handlers";
import { createMemoryHandlers } from "./handlers/memory-handlers";
import { createVoiceHandlers } from "./handlers/voice-handlers";
import { createVoiceStreamHandlers } from "./handlers/voice-stream-handlers";
import { createBtwHandlers } from "./handlers/btw-handlers";
import { createBrowserHandlers } from "./handlers/browser-handlers";
import { createTeamHandlers } from "./handlers/team-handlers";
import { createCompassHandlers } from "./handlers/compass-handlers";
import { createOpenAIHandlers } from "./handlers/openai-handlers";
import { createClaudeAuthHandlers } from "./handlers/claude-auth-handlers";
import { createProviderAccountHandlers } from "./handlers/provider-account-handlers";
import { createForgeAccountHandlers } from "./handlers/forge-account-handlers";
import { createForgeRefusedHandlers, createForgeRefusedViewHandlers } from "./handlers/forge-refused-handlers";
import { createUsageHandlers } from "./handlers/usage-handlers";
import { createUsageStatsHandlers } from "./handlers/usage-stats-handlers";
import { createWorkspaceFolderHandlers } from "./handlers/workspace-folder-handlers";
import { createSettingsFileHandlers } from "./handlers/settings-file-handlers";
import { createRemoteChatSettingHandlers } from "./handlers/remote-chat-setting-handlers";
import { createUserMemoryViewHandlers } from "./handlers/user-memory-view-handlers";
import { createDesignHandlers } from "./handlers/design-handlers";
import { createUserModelHandlers } from "./handlers/user-model-handlers";
import { createArtifactHandlers } from "./handlers/artifact-handlers";
import { log } from "../../logger";

/**
 * Every message's handler, and the handlers a remote chat's view reaches on this computer's core (FOREIGN_VIEW_MESSAGES):
 * its voice messages, its user-setting writes, its usage reads and its reads and changes of this computer's notes and
 * global memories.
 */
export function createHandlerRegistry(deps: HandlerDependencies): { readonly handlers: HandlerRegistry; readonly foreignHandlers: ViewHandlerRegistry } {
  const voice = createVoiceHandlers(deps);
  const voiceStream = createVoiceStreamHandlers(deps);
  const chatDeps: HandlerDependencies = { ...deps, markUserTypedDuringTurn: voiceStream.markUserTypedDuringTurn };
  const settingsFiles = createSettingsFileHandlers(deps);
  const claudeAuth = createClaudeAuthHandlers(deps);
  const providerAccounts = createProviderAccountHandlers(deps);
  const forgeAccounts = createForgeAccountHandlers(deps);
  const usage = createUsageHandlers(deps);
  const userModels = createUserModelHandlers(deps);
  const settingsDeps: HandlerDependencies = {
    ...deps,
    postSettingsFileAvailability: settingsFiles.postAvailability,
    postClaudeAuthState: claudeAuth.postState,
    postProviderSignInState: providerAccounts.postState,
    postUserModelsState: userModels.postState,
    postForgeState: forgeAccounts.postState,
  };
  const handlers: HandlerRegistry = {
    log: (msg) => {
      if (msg.type === "log") log("[Webview]", msg.message);
    },

    cancelQueuedMessage: () => {},

    ...createChatHandlers(chatDeps),
    ...createPermissionHandlers(deps),
    ...createSettingsHandlers(settingsDeps),
    ...createSessionHandlers(deps),
    ...createHistoryHandlers(deps),
    ...createWorkspaceHandlers(deps),
    ...createModelHandlers(deps),
    ...createMemoryHandlers(deps),
    ...voice.handlers,
    ...voiceStream.handlers,
    ...createBtwHandlers(deps),
    ...createBrowserHandlers(deps),
    ...createTeamHandlers(deps),
    ...createCompassHandlers(deps),
    ...createOpenAIHandlers(deps),
    ...claudeAuth.handlers,
    ...providerAccounts.handlers,
    ...forgeAccounts.handlers,
    ...createForgeRefusedHandlers(deps),
    ...usage.handlers,
    ...createUsageStatsHandlers(deps),
    ...createWorkspaceFolderHandlers(deps),
    ...settingsFiles.handlers,
    ...createDesignHandlers(deps),
    ...userModels.handlers,
    ...createArtifactHandlers(deps),
  };
  return { handlers, foreignHandlers: { ...voice.viewHandlers, ...voiceStream.viewHandlers, ...createRemoteChatSettingHandlers(deps), ...usage.viewHandlers, ...createUserMemoryViewHandlers(deps), ...createForgeRefusedViewHandlers(deps) } };
}
