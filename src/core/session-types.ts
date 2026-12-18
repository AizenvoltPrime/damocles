import type { ForgeToolsPort } from './pi-session/tools/forge-tools';
import type { ThemeToolsHost } from './pi-session/tools/theme-tools';
import type { SecretsStore } from '../platform/secrets-store';
import type { PlatformWithWorktrees } from './worktrees/host';
import type { SettingsFolder } from '../platform/settings-store';
import type { PanelHost } from '../platform/window-service';
import type { PermissionHandler } from './permission-handler';
import type { ExtensionToWebviewMessage } from '../shared/types/messages';
import type { McpServerSpec } from './pi-session/mcp/types';
import type { ProjectCheckpointsOff } from './pi-session/checkpoints';
import type { UserContentBlock } from '../shared/types/content';
import type { EffortLevel } from '../shared/types/settings';
import type { MemoryService } from './memory';
import type { BrowserService } from './browser';
import type { TeamService } from './team';
import type { CompassService } from './compass';
import type { ForkContext, ForkSpawnArgs } from '../shared/types/session';
import type { DesignPanels, DesignSeed } from './design/tools/start-design';

/** MCP servers one panel may use, split by scope so user-scope servers share one connection window-wide. */
export interface McpScope {
  /** Enabled user-scope servers visible in at least one open folder; fed to the one process-wide user manager. */
  userUnion: Record<string, McpServerSpec>;
  /** Keys of `userUnion` visible in this panel's folder (not shadowed by a folder-scope entry there). */
  userVisible: string[];
  /** This folder's enabled, trust-permitted folder-scope servers. */
  folder: Record<string, McpServerSpec>;
  /** A daemon's core: the names of every client's relayed servers this scope was built from, enabled or not. */
  relayed?: readonly string[];
}

/** A session's browser and the chat panel its pages belong to, given together, so no session has one without the other. */
export interface SessionBrowser {
  readonly service: BrowserService;
  readonly chat: PanelHost;
}

/** Options for creating a chat session. */
export interface SessionOptions {
  cwd: string;
  /** The folder the chat's per-chat settings are read for; undefined on the home target, which reads user settings. */
  settingsFolder: SettingsFolder | undefined;
  /** `FolderTarget.projectScope`: false on the home target, whose chat takes no checkpoints. */
  projectScope: boolean;
  /** Why the project folder takes no checkpoints (`projectCheckpointsOff`), read once for `cwd` before the session is made. */
  projectCheckpointsOff?: ProjectCheckpointsOff;
  platform: PlatformWithWorktrees;
  permissionHandler: PermissionHandler;
  onMessage: (message: ExtensionToWebviewMessage) => void;
  /** A daemon's core: posts to each view of the chat the messages built for that view's client (undefined: not known yet). */
  onViewMessages?: (build: (clientId: string | undefined) => readonly ExtensionToWebviewMessage[]) => void;
  /**
   * `stored`: the session already has its file on disk (a resumed or forked one); a new one gets it with its first prompt.
   * `resumed`: a stored conversation a resume opened, which the router shows itself once its history is replayed.
   */
  onSessionIdChange?: (sessionId: string | null, stored: boolean, resumed: boolean) => void;
  /** A clear replaced the stored conversation, once its replacement is installed; no other reset, a resume or a detach tells it. */
  onConversationCleared?: (replacedSessionId: string) => void;
  /** The conversation's file first exists, or a listed field of it changed: the host re-reads its list row. */
  onSessionPersisted?: (sessionId: string) => void;
  onAssistantTextFinal?: (text: string) => void;
  mcpScope?: McpScope;
  /** The chat's model; absent when the panel holds none and `damocles.model` is unset in every scope, the only case a start may replace it with a signed-in one. */
  model?: string;
  memoryService?: MemoryService;
  /** The browser, and the chat panel this session runs in, which owns its agents' pages; absent, the session has no browser tools. */
  browser?: SessionBrowser;
  /** A desktop chat's GitHub and GitLab tools, for the working folder `folder` reads at each call. */
  forgeTools?: (folder: () => string) => ForgeToolsPort;
  /** The desktop theme tools, a main chat's alone: this computer's desktop core, or a daemon's relay to the turn's device. */
  themeTools?: ThemeToolsHost;
  panelId?: string;
  teamService?: TeamService;
  compassService?: CompassService;
  onSpawnFork?: (args: ForkSpawnArgs) => Promise<void>;
  forkContext?: ForkContext;
  resolveThinking: (model: string) => {
    thinkingDisabled: boolean;
    effort: EffortLevel | null;
  };
  /** A resumed conversation continues on the model value and pi thinking level its session file recorded, reported once pi installed its session; the model itself is reported through `onModelChange`. */
  onRecordedSelection?: (model: string, thinkingLevel: string | undefined) => void;
  /** The model the chat shows, which pi may not run yet, and the adopted pi model's window, after the start and every switch attempt; `committed` is false only for a factory default not yet picked, recorded or run. */
  onModelChange?: (model: string, contextWindow: number, committed: boolean) => void;
  /** Whether to prefer the OpenAI API key over a ChatGPT or Codex sign-in when both are configured. */
  getPreferOpenAIApiKey?: () => boolean;
  secrets?: SecretsStore;
  /** A new design chat's identity, recorded as its role entry at its first bind (PD-23). */
  design?: DesignSeed;
  /** How StartDesign opens and shows design chats; absent where the host has no panels for them. */
  designPanels?: DesignPanels;
  /** Posts the panel's settings again after core changed one on its own: a design chat binds in default mode (PD-25). */
  republishSettings?: () => void;
}

/** Content input type — text string or array of content blocks (text + images). */
export type ContentInput = string | UserContentBlock[];

/** Rewind option for file/conversation restoration. */
export type RewindOption = 'fork-conversation' | 'code-only' | 'fork-and-rewind-code';
