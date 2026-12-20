export const TOOL_READ = "Read";
export const TOOL_WRITE = "Write";
export const TOOL_EDIT = "Edit";
export const TOOL_BASH = "Bash";
export const TOOL_GLOB = "Glob";
export const TOOL_GREP = "Grep";
export const TOOL_LS = "Ls";
export const TOOL_WEB_SEARCH = "WebSearch";
export const TOOL_WEB_FETCH = "WebFetch";
export const TOOL_CODE_SEARCH = "CodeSearch";
export const TOOL_FEED_READ = "FeedRead";
export const TOOL_YOUTUBE_TRANSCRIPT = "YouTubeTranscript";
export const TOOL_AGENT = "Agent";
export const TOOL_GET_SUBAGENT_RESULT = "GetSubagentResult";
export const TOOL_STEER_SUBAGENT = "SteerSubagent";
export const TOOL_SKILL = "Skill";
export const TOOL_ENTER_PLAN_MODE = "EnterPlanMode";
export const TOOL_EXIT_PLAN_MODE = "ExitPlanMode";
export const TOOL_ASK_USER_QUESTION = "AskUserQuestion";
export const TOOL_BROWSER_REQUEST_INPUT = "BrowserRequestInput";
export const TOOL_NOTEBOOK_EDIT = "NotebookEdit";
export const TOOL_LSP = "LSP";
export const TOOL_TOOL_SEARCH = "ToolSearch";
export const TOOL_CRON_CREATE = "CronCreate";
export const TOOL_CRON_DELETE = "CronDelete";
export const TOOL_CRON_LIST = "CronList";
export const TOOL_POWERSHELL = "PowerShell";
export const TOOL_STRUCTURED_OUTPUT = "StructuredOutput";
export const TOOL_GENERATE_IMAGE = "GenerateImage";
export const TOOL_START_DESIGN = "StartDesign";
export const TOOL_FINISH_DESIGN = "FinishDesign";
export const TOOL_INVENTORY = "Inventory";
export const TOOL_EXTRACT_TOKENS = "ExtractTokens";
export const TOOL_IMPORT_ASSET = "ImportAsset";
export const TOOL_RECORD_DECISION = "RecordDecision";
export const TOOL_DESIGN_CHECK = "DesignCheck";
export const TOOL_DESIGN_SCREENSHOT = "DesignScreenshot";
export const TOOL_LOAD_DESIGN_SKILL = "LoadDesignSkill";
export const TOOL_PREVIEW_JOURNEY = "PreviewJourney";
export const TOOL_DECLARE_TWEAKS = "DeclareTweaks";
export const TOOL_MAP_REFERENCE = "MapReference";
export const TOOL_DESIGN_PARITY = "DesignParity";
export const TOOL_REMOVE_DESIGN_FILE = "RemoveDesignFile";
export const TOOL_OPEN_PREVIEW = "OpenPreview";
export const TOOL_FORGE_PIPELINES = "ForgePipelines";
export const TOOL_FORGE_JOBS = "ForgeJobs";
export const TOOL_FORGE_JOB_LOG = "ForgeJobLog";
export const TOOL_FORGE_MERGE_REQUEST = "ForgeMergeRequest";
export const TOOL_FORGE_MERGE_REQUESTS = "ForgeMergeRequests";
export const TOOL_FORGE_ISSUE = "ForgeIssue";
export const TOOL_FORGE_ISSUES = "ForgeIssues";
export const TOOL_FORGE_JOB_ACTION = "ForgeJobAction";
export const TOOL_FORGE_OPEN_MERGE_REQUEST = "ForgeOpenMergeRequest";
export const TOOL_FORGE_COMMENT = "ForgeComment";
export const TOOL_THEME_READ = "ThemeRead";
export const TOOL_THEME_SET = "ThemeSet";
export const TOOL_THEME_SCHEDULE = "ThemeSchedule";
export const TOOL_ARTIFACT_SCREENSHOT = "ArtifactScreenshot";
export const TOOL_OPEN_ARTIFACT = "OpenArtifact";

/** The desktop app's theme tools, run only by this computer's desktop core for a main chat. */
export const THEME_TOOLS: ReadonlySet<string> = new Set([TOOL_THEME_READ, TOOL_THEME_SET, TOOL_THEME_SCHEDULE]);

/** The artifact tools, which a chat of a host that shows artifacts and its nested agents run. */
export const ARTIFACT_TOOLS: ReadonlySet<string> = new Set([TOOL_ARTIFACT_SCREENSHOT, TOOL_OPEN_ARTIFACT]);

/** The GitHub and GitLab tools that only read the server. */
export const FORGE_READ_TOOLS: ReadonlySet<string> = new Set([TOOL_FORGE_PIPELINES, TOOL_FORGE_JOBS, TOOL_FORGE_JOB_LOG, TOOL_FORGE_MERGE_REQUEST, TOOL_FORGE_MERGE_REQUESTS, TOOL_FORGE_ISSUE, TOOL_FORGE_ISSUES]);
/** The GitHub and GitLab tools that write to the server as the user; the gate classifies them as writes. */
export const FORGE_WRITE_TOOLS: ReadonlySet<string> = new Set([TOOL_FORGE_JOB_ACTION, TOOL_FORGE_OPEN_MERGE_REQUEST, TOOL_FORGE_COMMENT]);
/** Every GitHub and GitLab tool. */
export const FORGE_TOOLS: ReadonlySet<string> = new Set([...FORGE_READ_TOOLS, ...FORGE_WRITE_TOOLS]);

/** The design chat's tools that `DesignToolCard` renders; StartDesign, FinishDesign, PreviewJourney and DesignParity have their own cards. */
export const DESIGN_CHAT_TOOLS: ReadonlySet<string> = new Set([
  TOOL_INVENTORY, TOOL_EXTRACT_TOKENS, TOOL_IMPORT_ASSET, TOOL_DESIGN_CHECK, TOOL_RECORD_DECISION, TOOL_DESIGN_SCREENSHOT, TOOL_LOAD_DESIGN_SKILL, TOOL_DECLARE_TWEAKS, TOOL_MAP_REFERENCE,
  TOOL_REMOVE_DESIGN_FILE, TOOL_OPEN_PREVIEW,
]);

/** The cross-server MCP resource tools (pi 1.10.0's names); each call names its server in `input.server`. */
export const MCP_RESOURCE_TOOL_NAMES = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'] as const;
export type McpResourceToolName = typeof MCP_RESOURCE_TOOL_NAMES[number];
export function isMcpResourceToolName(name: string): name is McpResourceToolName {
  return (MCP_RESOURCE_TOOL_NAMES as readonly string[]).includes(name);
}
/** A server's own tool (`mcp__<server>__<tool>`) or one of the cross-server resource tools. */
export function isMcpToolName(name: string): boolean {
  return name.startsWith("mcp__") || isMcpResourceToolName(name);
}

export const FILE_TOOLS: Set<string> = new Set([TOOL_READ, TOOL_WRITE, TOOL_EDIT, TOOL_GLOB, TOOL_GREP]);
export const WRITE_TOOLS: Set<string> = new Set([TOOL_WRITE, TOOL_EDIT, TOOL_GENERATE_IMAGE]);
export const READ_ONLY_TOOLS: Set<string> = new Set([TOOL_READ, TOOL_GLOB, TOOL_GREP, TOOL_LS, TOOL_WEB_FETCH, TOOL_WEB_SEARCH, TOOL_CODE_SEARCH, TOOL_FEED_READ, TOOL_YOUTUBE_TRANSCRIPT, TOOL_LSP, TOOL_TOOL_SEARCH, ...MCP_RESOURCE_TOOL_NAMES, ...FORGE_READ_TOOLS]);
export const IGNORED_TOOLS: Set<string> = new Set([TOOL_ENTER_PLAN_MODE, TOOL_EXIT_PLAN_MODE, TOOL_ASK_USER_QUESTION]);
export const CRON_TOOLS: Set<string> = new Set([TOOL_CRON_CREATE, TOOL_CRON_DELETE, TOOL_CRON_LIST]);
export const ORCHESTRATION_TOOLS: Set<string> = new Set([TOOL_AGENT]);
/** The three native subagent tools (Phase 5). Excluded from nested subagent allowlists (no recursion). */
export const SUBAGENT_TOOLS: Set<string> = new Set([TOOL_AGENT, TOOL_GET_SUBAGENT_RESULT, TOOL_STEER_SUBAGENT]);
/** Plan-mode entry/exit tools. Plan mode is a top-level panel concern owned by the primary session, so
 *  these are excluded from every subagent allowlist — a nested agent must never enter or exit plan mode. */
export const PLAN_MODE_TOOLS: Set<string> = new Set([TOOL_ENTER_PLAN_MODE, TOOL_EXIT_PLAN_MODE]);
// Read-only: this set decides whether a call needs shell approval, so an importer must not be able to
// widen it with `.add()`.
export const SHELL_TOOLS: ReadonlySet<string> = new Set([TOOL_BASH, TOOL_POWERSHELL]);
// Streaming-capable shell tools. Kept separate from SHELL_TOOLS: a future non-streaming shell tool joins one without the other.
// Also the cancellable set: the card shows Stop, the gate admits a cancel entry and `buildCustomTools` wraps the tool for exactly these.
export const LIVE_OUTPUT_TOOLS: ReadonlySet<string> = new Set([TOOL_BASH, TOOL_POWERSHELL]);

export type ShellToolName = "Bash" | "PowerShell";
export function isShellTool(name: string): name is ShellToolName {
  return SHELL_TOOLS.has(name);
}

export const TEAM_CREATE_TOOL = 'create_team';
export const TEAM_RESUME_TOOL = 'resume_team';
/** The primary agent's team tools besides create_team. A nested agent never gets them (no recursion). */
export const TEAM_MANAGEMENT_TOOLS: Set<string> = new Set([
  'get_team_status',
  'cancel_team',
  TEAM_RESUME_TOOL,
]);
