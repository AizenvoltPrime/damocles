import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { PiCodingAgentModule } from '../pi-loader';
import type { PermissionHandler } from '../../permission-handler';
import type { MemoryService } from '../../memory';
import type { CompassService } from '../../compass';
import type { SessionBrowser } from '../../session-types';
import type { RemoteHost } from '../../../platform/remote-host';
import {
  TOOL_EDIT,
  TOOL_POWERSHELL,
  TOOL_ENTER_PLAN_MODE,
  TOOL_EXIT_PLAN_MODE,
  TOOL_ASK_USER_QUESTION,
  TOOL_AGENT,
  TOOL_GET_SUBAGENT_RESULT,
  TOOL_STEER_SUBAGENT,
  LIVE_OUTPUT_TOOLS,
} from '../../../shared/tool-names';
import { mapPiToolName } from '../tool-normalization';
import { createEditTool } from './edit-tool';
import { createBashTool, type ShellOptions } from './bash-tool';
import { createFindTool, createGrepTool, type ReadRuleCover } from './search-tools';
import { createWriteTool } from './write-tool';
import { diffService } from '../../diff';
import { createLsTool } from './ls-tool';
import { createReadTool } from './read-tool';
import { resolveRgPath } from '../../chat-panel/ripgrep';
import { platform } from '../../platform-host';
import { relayedBrowserTools } from './browser-relay';
import type { ChatServedFiles } from '../../browser/served-files';
import { CHAT_BROWSER_SCOPE } from '../../../shared/remote-user';
import { withPerCallCancel } from './cancellable-shell';
import type { ShellCancelStore } from './shell-cancel-registry';
import type { ShellCredentials } from './shell-credentials';
import type { SessionJob } from '../../process-launcher';
import { createPowerShellTool } from './powershell-tool';
import { createPlanModeTools } from './plan-mode-tools';
import { createAskUserQuestionTool, type QuestionAsker, type QuestionDecisions } from './ask-user-question-tool';
import { createDesignChatTools, createDesignCheckTool, createImportAssetTool, type DesignChatToolDeps, type ImportAssetDeps } from '../../design/tools/design-chat-tools';
import { createFinishDesignTool } from '../../design/tools/finish-design';
import { createDesignScreenshotTool } from '../../design/tools/design-screenshot';
import { createPreviewJourneyTool } from '../../design/tools/preview-journey';
import { createDeclareTweaksTool } from '../../design/tools/declare-tweaks';
import { createMapReferenceTool } from '../../design/tools/map-reference';
import { createDesignFileTools } from '../../design/tools/design-file-tools';
import { createDesignParityTool, type DesignParityDeps } from '../../design/tools/design-parity';
import type { DesignRuleSet } from '../../design/rule-set';
import { createStartDesignTool, type StartDesignDeps } from '../../design/tools/start-design';
import { buildMemoryPiTools, MEMORY_PI_TOOL_NAMES } from './memory-tools';
import { buildCompassPiTools, COMPASS_PI_TOOL_NAMES } from './compass-tools';
import { buildBrowserPiTools, BROWSER_PI_TOOL_NAMES } from './browser-tools';
import { abortableTool } from './abortable-tool';
import { createGenerateImageTool, type ImageToolDeps } from './image-tools';
import { IMAGE_PI_TOOL_NAMES } from './image-tool-specs';
import { FORGE_PI_TOOL_NAMES } from './forge-tool-specs';
import { buildForgeTools, type ForgeToolsPort } from './forge-tools';
import { THEME_PI_TOOL_NAMES } from './theme-tool-specs';
import { buildThemeToolsOn, type ThemeBackend, type ThemeFlowDeps } from './theme-tools';
import { createBrowserRequestInputTool } from './browser-request-input-tool';
import { createArtifactScreenshotTool, type ArtifactScreenshotDeps } from '../../artifacts/tools/artifact-screenshot';
import { createOpenArtifactTool } from '../../artifacts/tools/open-artifact';
import { ARTIFACT_PI_TOOL_NAMES } from '../../artifacts/tools/artifact-tool-specs';
import { buildWebPiTools } from '../web-access';
import { buildSubagentTools, NO_USER_INPUT, type UserInput } from './subagent-tools';
import { buildTeamMainPiTools, type TeamServiceRef } from './team-tools';
import type { AgentManager } from '../subagents/agent-manager';
import { identityFolder } from '../../worktrees/personal-config';
import { createMcpResourceTools } from './mcp-resource-tools';
import type { McpToolSource } from '../mcp/tool-source';
import type { McpModule } from '../mcp/mcp-client-loader';

/**
 * The inputs `buildCustomTools` needs. Note what is NOT here: MCP tool definitions. A nested agent's
 * `mcp__*` definitions come from its per-spawn `NestedMcpToolset` (`tools/mcp-tools.ts`) and are
 * APPENDED by the caller to this function's result — the same shape the `team_*` tools use. Keeping
 * them out is deliberate: the MCP set is per-SPAWN (frozen at spawn, minus that agent's
 * `disallowed_tools`), while these deps describe the panel-level services, so folding MCP in here would
 * either take a second descriptor read or force every caller to pass the snapshot through.
 */
export interface CustomToolDeps {
  pi: PiCodingAgentModule;
  cwd: string;
  permissionHandler: PermissionHandler;
  /** Required, with no default: a missing one would silently drop the user's configured shell. */
  getShellOptions: () => ShellOptions;
  /** The hosts of the chat's folders the permission gate allows (`ChatMachine.allowedNetworkHosts`), which Ls follows a link onto and a search's walk a `.git` file's pointer. */
  allowedNetworkHosts: () => Promise<ReadonlySet<string>>;
  /** Each shell call's git credential takeover, registered before its shell starts. */
  shellCredentials?: ShellCredentials;
  /** The session-lived store holding the per-call abort controllers of the shell calls the UI can stop. */
  shellCancel: ShellCancelStore;
  /** Delivers a cancel note as a real user turn to the agent that ran the command; supplied per build context. */
  deliverUserNote: (text: string) => void;
  /** The session-scoped job every shell command of this panel starts in. Nullable
   *  rather than optional, so a build site that omits it fails to compile instead of leaving a shell unscoped. */
  shellJob: SessionJob | undefined;
  /** Wired only when the panel's memory service is present (enabled-check is applied here). */
  memoryService?: MemoryService;
  /** Wired only when the panel's compass service is present. */
  compassService?: CompassService;
  /** The session's browser and the chat panel the agent runs in, which owns every page the agent opens (`SessionOptions.browser`). */
  browser?: SessionBrowser;
  /** The browser scope id this agent's browser tools bind to: the chat's human scope (main agent + human)
   *  when omitted, or a subagent/team-agent id for per-agent tab isolation. */
  browserScopeId?: string;
  /** A daemon's core's relay to the client showing the chat, the session's own `Platform.remote`: its browser calls run there. */
  browserRelay?: RemoteHost;
  /** The chat's project and design roots, whose file:// addresses its browser serves (local desktop) or relays (a daemon's core). */
  browserServedFiles?: ChatServedFiles;
  /** The current session id, for the memory tools (mirrors the SDK factory's `getSessionId`). */
  getSessionId: () => string;
  /** The session's deterministic plan path, named in the EnterPlanMode result so a model that enters
   *  plan mode mid-turn (when the system prompt doesn't yet carry the path) knows where to write its
   *  plan. Read at execute time. Wired only for the primary panel (subagents omit it). */
  getPlanFilePath?: () => string;
  /**
   * The per-PiSession subagent manager (Phase 5). When present, the three subagent tools
   * (Agent/GetSubagentResult/SteerSubagent) are appended. A NESTED subagent's customTools are built
   * WITHOUT this — that omission, plus resolveAgentToolset stripping the names, is what prevents
   * subagent recursion (FR-11).
   */
  subagentManager?: AgentManager;
  /** What the user queued while the session runs, which ends a GetSubagentResult wait early; passed with `subagentManager`. */
  userInput?: UserInput;
  /**
   * The panel's team service (US-024d). When present AND `damocles.team.enabled`, the 4 main team tools
   * (create_team/get_team_status/cancel_team/resume_team) are appended. A NESTED subagent's and a TEAM AGENT's
   * customTools are built WITHOUT this, so they never get the main team tools (no nested-team recursion).
   */
  teamService?: TeamServiceRef;
  /** When present, `GenerateImage` is appended, for the chat and every agent it starts. */
  imageGeneration?: Pick<ImageToolDeps, 'getRuntime' | 'getModelId'>;
  /** The chat's GitHub and GitLab tools; built while inert, like the web tools, for the chat and every agent it starts. */
  forgeTools?: ForgeToolsPort;
  /** The desktop theme tools; only the primary session of this computer's desktop core passes it, never a nested agent. */
  themeTools?: ThemeFlowDeps & { readonly backend: ThemeBackend };
  /** ArtifactScreenshot and OpenArtifact, on a host that shows artifacts; for a nested agent they name the parent chat's panel, beside which they open and render. */
  artifactTools?: ArtifactScreenshotDeps;
  /** A nested agent's ImportAsset outside a design chat; the primary session builds it with `design`. */
  artifactImport?: ImportAssetDeps;
  /** A nested agent's DesignParity outside a design chat, over its parent chat's link and spend; the primary session builds it with `design`. */
  designParity?: DesignParityDeps;
  /** Whether the multi-agent Team feature is live (`teamService` present AND `damocles.team.enabled`).
   *  Selects whether the team rung appears in the EnterPlanMode guidance's delivery-mechanism ladder. */
  isTeamEnabled?: () => boolean;
  /**
   * The panel's MCP source and the resources its tool list turns off, both read per call. When present,
   * the three MCP resource tools are appended over its live resource servers. Only the panel passes it: a
   * nested agent's resource tools come from its frozen `NestedMcpToolset`.
   */
  mcpResources?: {
    mcp: McpModule;
    source: () => McpToolSource | null;
    disabledResource: () => (server: string, uri: string) => boolean;
  };
  /**
   * The design tools (PD-42), built for the primary session only, while design mode is off too: whether each is active
   * follows the setting and the chat's role (`fullActiveToolNames`). A nested agent builds only what `nested.design` grants it, and ImportAsset and
   * DesignParity through `artifactImport` and `designParity`.
   */
  design?: {
    chat: DesignChatToolDeps;
    start: StartDesignDeps;
    parity: DesignParityDeps;
    questionDecisions: QuestionDecisions;
    /** The design chat's recorded rule set, else the host's; the tool descriptions read it, so it is fixed for the session. */
    ruleSet: DesignRuleSet;
    /**
     * A design chat, whose AskUserQuestion takes design-kind previews (PD-18), records decisions and runs its batch in order;
     * fixed for the session like the rule set.
     */
    designPreviews: boolean;
  };
  /** A subagent's build: who asks its questions, and in a design chat the verification tools it was granted (D99). */
  nested?: {
    asker: QuestionAsker;
    /** Present only in a design chat, so the agent's AskUserQuestion takes design-kind previews as the designer's does. */
    design?: {
      chat: DesignChatToolDeps;
      ruleSet: DesignRuleSet;
      /** The granted names; only these are built. */
      tools: readonly string[];
      /** Records the agent's answers on the design chat's branch. */
      questionDecisions: QuestionDecisions;
    };
  };
}

/**
 * Inputs needed to enumerate the ACTIVE in-process MCP module tool names (the active-set helper).
 * Each subsystem's membership is its live enabled-state, NOT mere service presence — the services are
 * always wired (so their inert tools are built once), but only an enabled subsystem is activated.
 */
export interface ModuleToolNameDeps {
  memoryService?: MemoryService;
  compassService?: CompassService;
  /** The live `damocles.browser.enabled` read, computed by the caller (PiSession). */
  browserEnabled: boolean;
  /** `damocles.imageGeneration.enabled` AND `imageAvailability(...).available`, computed by the caller. */
  imageEligible: boolean;
  /** The chat has GitHub and GitLab tools (a desktop core) AND `damocles.desktop.forge.agentTools`, computed by the caller. */
  forgeEligible: boolean;
  /** The chat has the theme tools (this computer's desktop core) AND `damocles.desktop.themes.agentTools`, computed by the caller. */
  themeEligible: boolean;
  /** The host shows artifacts (`Platform.artifactPages`) AND `damocles.desktop.artifacts.enabled`, computed by the caller. */
  artifactsEligible: boolean;
}

/**
 * Names of pi built-ins that a Damocles tool REPLACES rather than adds. They stay out of
 * `CUSTOM_TOOL_NAMES` because `PI_NATIVE_ACTIVE_TOOLS` already carries them, and listing an override
 * in both makes `fullActiveToolNames` name it twice.
 */
export const OVERRIDE_TOOL_NAMES: readonly string[] = ['bash', 'grep', 'find', 'write', 'ls', 'read'];

/**
 * Names of the Damocles custom tools, in active-set order. Every name MUST also be passed in the
 * session's `tools` list to be callable (US-003).
 */
export const CUSTOM_TOOL_NAMES: readonly string[] = [
  TOOL_EDIT,
  TOOL_POWERSHELL,
  TOOL_ENTER_PLAN_MODE,
  TOOL_EXIT_PLAN_MODE,
  TOOL_ASK_USER_QUESTION,
  TOOL_AGENT,
  TOOL_GET_SUBAGENT_RESULT,
  TOOL_STEER_SUBAGENT,
];

/**
 * Build the per-session Damocles custom tool definitions, each closing over this panel's `cwd` and
 * `permissionHandler`. Replaces the CC tools pi lacks (Edit, PowerShell, plan, question). `bash` is pi's own tool, re-registered
 * here under the same name so the panel owns a per-call abort controller for it; `grep` and `find`
 * are re-registered so they run the bundled ripgrep instead of pi's download of rg and fd; `write` is
 * re-registered so a write that replaces a file records its patch; `ls` is re-registered with file
 * operations from Damocles' bundle, which treat an `.asar` as a file; `read` is re-registered so its
 * file reads take the file's mutation queue slot.
 */
export function buildCustomTools(deps: CustomToolDeps): ToolDefinition[] {
  const { pi, cwd, permissionHandler, getShellOptions, allowedNetworkHosts, shellCancel, deliverUserNote, shellJob, memoryService, compassService, browser, browserScopeId, browserRelay, browserServedFiles, getSessionId, getPlanFilePath, subagentManager, userInput, teamService, imageGeneration, isTeamEnabled, mcpResources, design, nested } = deps;
  const nestedDesign = nested?.design;
  // Bound here because this is the only place that knows which agent the tools being built run in.
  const cancelRegistry = shellCancel.forContext(deliverUserNote);
  const rgPath = (): Promise<string> => resolveRgPath(platform().paths);
  const readRuleFilter = (): Promise<ReadRuleCover> => permissionHandler.readRuleFilter();
  const [enterPlan, exitPlan] = createPlanModeTools(pi, permissionHandler, getPlanFilePath, isTeamEnabled);
  // The gate admits a cancel entry for exactly the `LIVE_OUTPUT_TOOLS`, so the wrap follows the same set.
  const cancellable = (tool: ToolDefinition): ToolDefinition =>
    LIVE_OUTPUT_TOOLS.has(mapPiToolName(tool.name)) ? withPerCallCancel(tool, cancelRegistry) : tool;
  const tools: ToolDefinition[] = [
    createBashTool(pi, cwd, { getShellOptions, shellJob, ...(deps.shellCredentials ? { shellCredentials: deps.shellCredentials } : {}) }),
    createGrepTool(pi, cwd, rgPath, readRuleFilter, allowedNetworkHosts),
    createFindTool(pi, cwd, readRuleFilter, allowedNetworkHosts),
    createWriteTool(pi, cwd, diffService()),
    createLsTool(pi, cwd, allowedNetworkHosts),
    createReadTool(pi, cwd),
    createEditTool(pi, cwd, diffService()),
    createPowerShellTool(pi, cwd, shellJob, () => getShellOptions().env, deps.shellCredentials),
    enterPlan,
    exitPlan,
    // only a design chat's questions, and its subagents', record decisions
    createAskUserQuestionTool(pi, permissionHandler, design?.designPreviews ? design.questionDecisions : nestedDesign?.questionDecisions, design?.designPreviews ?? nestedDesign !== undefined, nested?.asker),
  ].map(cancellable);

  // Build module tools whenever their service object is present — NOT gated by `.isEnabled`. Built-but-
  // inactive tools cost nothing (pi sends only ACTIVE tools to the model), and building them up front is
  // what lets a subsystem toggled ON mid-conversation activate live (it has tools ready to activate).
  if (memoryService) {
    tools.push(...buildMemoryPiTools({ pi, memoryService, getSessionId, workspace: identityFolder(cwd) }));
  }
  if (compassService) {
    tools.push(...buildCompassPiTools({ pi, compassService }));
  }
  if (browser) {
    const { service: browserService, chat: browserChat } = browser;
    // Per-agent scope binding at closure-construction time: the main agent (no scope id) shares its chat's
    // human scope with the human; each subagent/team agent passes its own id for tab isolation.
    // Both are idempotent, so a rebuild (per session / per spawn) reuses the scope.
    const scope = browserScopeId !== undefined ? browserService.createAgentScope(browserScopeId, browserChat) : browserService.chatScope(browserChat);
    const browserTools = buildBrowserPiTools({ pi, scope, ...(browserServedFiles && !browserRelay ? { served: browserServedFiles } : {}) });
    // The interactive form-fill tool (Slice 4) mirrors AskUserQuestion: it drives the permission handler
    // (FormManager) directly through `canUseTool`. It is built HERE (a leaf module) rather than inside
    // `buildBrowserPiTools` to avoid an eval-time import cycle via permission-gate → tool-catalog →
    // browser-tools. `abortableTool` gives it the same turn-abort boundary as the other browser tools.
    browserTools.push(abortableTool(createBrowserRequestInputTool(pi, scope, permissionHandler)));
    // a daemon's core has no browser: the client showing the chat runs each call in the chat's scope there
    tools.push(...(browserRelay ? relayedBrowserTools(browserTools, browserRelay, browserChat, browserScopeId ?? CHAT_BROWSER_SCOPE, browserServedFiles).map(abortableTool) : browserTools));
  }

  // Subagent tools only when a manager is wired (the primary session). Nested subagents build their
  // customTools WITHOUT a manager, so they never receive these — no recursion (FR-11).
  if (subagentManager) {
    tools.push(...buildSubagentTools(pi, subagentManager, userInput ?? NO_USER_INPUT));
  }

  // The 4 main team tools only when a team service is wired (the primary session) — subagents and team
  // agents build customTools WITHOUT it. Built even when team is currently disabled (cheap, inert when
  // not in the active set), so a mid-conversation enable activates them live. The per-turn active-set
  // gate (`isTeamEnabled()` in fullActiveToolNames) controls availability.
  if (teamService) {
    tools.push(...buildTeamMainPiTools(pi, teamService));
  }

  // Web tools are built unconditionally (cheap, inert when not active — same rationale as the module
  // tools). The active-set gate (`isWebSearchEnabled()`) controls availability per turn, and building
  // them up front lets `tools:*` subagents inherit them and the live toggle take effect with no reload.
  tools.push(...buildWebPiTools({ pi, webHostFilter: () => permissionHandler.webHostFilter() }));

  // Built while inert, like the web tools, so enabling it mid-conversation activates it live.
  if (imageGeneration) {
    tools.push(createGenerateImageTool({ pi, cwd, ...imageGeneration }));
  }

  // Built while inert, like the web tools: whether they are active follows the setting and the accounts.
  if (deps.forgeTools) {
    tools.push(...buildForgeTools(deps.forgeTools).map(abortableTool));
  }

  // Built while inert: whether they are active follows the setting. Not wrapped in abortableTool: each ends its own waits on
  // the turn's abort and settles its card, its stage and its draft, which an orphaned call would leave behind.
  if (deps.themeTools) {
    tools.push(...buildThemeToolsOn(deps.themeTools.backend, deps.themeTools));
  }

  // Built while inert: whether they are active follows the setting. Their renders run in an app, so the turn's Stop must not wait on them.
  if (deps.artifactTools) {
    tools.push(abortableTool(createArtifactScreenshotTool(pi, deps.artifactTools)), createOpenArtifactTool(pi, deps.artifactTools));
  }
  if (deps.artifactImport) {
    tools.push(createImportAssetTool(pi, deps.artifactImport));
  }
  // its renders and captures run in the client, so the agent's Stop must not wait on them
  if (deps.designParity) {
    tools.push(abortableTool(createDesignParityTool(pi, deps.designParity)));
  }

  // Built while inert, like the web tools: whether they are active follows the resource servers.
  if (mcpResources) {
    tools.push(...createMcpResourceTools({
      mcp: mcpResources.mcp,
      source: mcpResources.source,
      disabledResource: mcpResources.disabledResource,
      ruleFilter: (toolName) => permissionHandler.mcpResourceRuleFilter(toolName),
    }));
  }

  if (design) {
    tools.push(
      createStartDesignTool(pi, design.start),
      ...createDesignChatTools(pi, design.chat, design.ruleSet),
      createFinishDesignTool(pi, design.chat),
      createDeclareTweaksTool(pi, design.chat),
      createMapReferenceTool(pi, design.chat),
      ...createDesignFileTools(pi, design.chat, design.ruleSet),
      // their renders run in the client, so the turn's Stop must not wait on them
      abortableTool(createDesignScreenshotTool(pi, design.chat)),
      abortableTool(createPreviewJourneyTool(pi, design.chat)),
      abortableTool(createDesignParityTool(pi, design.parity)),
    );
  }

  if (nestedDesign) {
    const granted = new Set(nestedDesign.tools);
    const verification = [
      createDesignCheckTool(pi, nestedDesign.chat, nestedDesign.ruleSet),
      createDesignScreenshotTool(pi, nestedDesign.chat),
      createPreviewJourneyTool(pi, nestedDesign.chat),
    ];
    // their renders run in the client, so the agent's Stop must not wait on them
    tools.push(...verification.filter((tool) => granted.has(tool.name)).map(abortableTool));
  }

  return tools;
}

/**
 * The names of the ACTIVE in-process MCP module tools, so the active tool set can include them. Each
 * subsystem contributes its names only when LIVE-enabled: memory/compass via their `isEnabled` getter,
 * browser via the `damocles.browser.enabled` read the caller passes in. The per-tool disabled set is
 * subtracted by the caller (`PiSession.fullActiveToolNames`).
 */
export function moduleToolNames(deps: ModuleToolNameDeps): string[] {
  const names: string[] = [];
  if (deps.memoryService?.isEnabled) names.push(...MEMORY_PI_TOOL_NAMES);
  if (deps.compassService?.isEnabled) names.push(...COMPASS_PI_TOOL_NAMES);
  if (deps.browserEnabled) names.push(...BROWSER_PI_TOOL_NAMES);
  if (deps.imageEligible) names.push(...IMAGE_PI_TOOL_NAMES);
  if (deps.forgeEligible) names.push(...FORGE_PI_TOOL_NAMES);
  if (deps.themeEligible) names.push(...THEME_PI_TOOL_NAMES);
  if (deps.artifactsEligible) names.push(...ARTIFACT_PI_TOOL_NAMES);
  return names;
}
