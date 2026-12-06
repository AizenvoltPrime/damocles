import type { ToolCatalogEntry } from '@shared/types/tools';
import {
  TOOL_READ,
  TOOL_WRITE,
  TOOL_EDIT,
  TOOL_BASH,
  TOOL_POWERSHELL,
  TOOL_GREP,
  TOOL_GLOB,
  TOOL_LS,
  TOOL_ASK_USER_QUESTION,
  TOOL_ENTER_PLAN_MODE,
  TOOL_EXIT_PLAN_MODE,
  TOOL_TOOL_SEARCH,
  TOOL_AGENT,
  TOOL_GET_SUBAGENT_RESULT,
  TOOL_STEER_SUBAGENT,
} from '../../../shared/tool-names';
import { WEB_TOOL_CATALOG } from '../web-access';
import { MEMORY_TOOL_CATALOG, MEMORY_PI_TOOL_NAMES } from './memory-tools';
import { COMPASS_TOOL_CATALOG, COMPASS_PI_TOOL_NAMES } from './compass-tools';
import { BROWSER_TOOL_CATALOG, BROWSER_PI_TOOL_NAMES } from './browser-tools';
import { TEAM_TOOL_CATALOG, TEAM_MAIN_PI_TOOL_NAMES, TEAM_AGENT_PI_TOOL_NAMES } from './team-tools';
import { IMAGE_TOOL_CATALOG } from './image-tool-specs';
import { FORGE_TOOL_CATALOG } from './forge-tool-specs';
import { THEME_TOOL_CATALOG } from './theme-tool-specs';
import { ARTIFACT_TOOL_CATALOG } from '../../artifacts/tools/artifact-tool-specs';
import { DESIGN_TOOL_CATALOG } from '../../design/tools/design-tool-specs';

/**
 * The aggregated Tools-panel catalog. Each subsystem owns its own ordered catalog (`*_TOOL_CATALOG`);
 * this module unions them with the always-on Core built-ins and the switchable Web tools, and derives the
 * set of names the permission gate auto-allows as in-process module tools. Single source of truth for
 * the panel (`ChatSession.getToolStatus`) and the gate (`runPermissionGate`).
 */

/** Native pi + Damocles custom built-ins. Always on (`toggleable: false`) — shown locked in the panel. */
const CORE_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  { name: TOOL_READ, label: 'Read', description: 'Read a file.', group: 'core', toggleable: false },
  { name: TOOL_WRITE, label: 'Write', description: 'Write a file.', group: 'core', toggleable: false },
  { name: TOOL_EDIT, label: 'Edit', description: 'Edit a file.', group: 'core', toggleable: false },
  { name: TOOL_BASH, label: 'Bash', description: 'Run a shell command.', group: 'core', toggleable: false },
  { name: TOOL_POWERSHELL, label: 'PowerShell', description: 'Run a PowerShell command.', group: 'core', toggleable: false },
  { name: TOOL_GREP, label: 'Grep', description: 'Search file contents.', group: 'core', toggleable: false },
  { name: TOOL_GLOB, label: 'Glob', description: 'Find files by pattern.', group: 'core', toggleable: false },
  { name: TOOL_LS, label: 'Ls', description: 'List a directory.', group: 'core', toggleable: false },
  { name: TOOL_ASK_USER_QUESTION, label: 'AskUserQuestion', description: 'Ask the user a question.', group: 'core', toggleable: false },
  { name: TOOL_ENTER_PLAN_MODE, label: 'EnterPlanMode', description: 'Enter plan mode.', group: 'core', toggleable: false },
  { name: TOOL_EXIT_PLAN_MODE, label: 'ExitPlanMode', description: 'Exit plan mode.', group: 'core', toggleable: false },
  // Core, not toggleable: turning it off would strand every deferred tool with no way to load it.
  { name: TOOL_TOOL_SEARCH, label: 'ToolSearch', description: 'Load additional tools into the session.', group: 'core', toggleable: false },
];

/** The native subagent tools (Phase 5). Toggleable as a group; surfaces in the Tools panel. */
const SUBAGENT_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  { name: TOOL_AGENT, label: 'Agent', description: 'Spawn a nested subagent for a focused task.', group: 'subagents', toggleable: true },
  { name: TOOL_GET_SUBAGENT_RESULT, label: 'GetSubagentResult', description: 'Read/await a background subagent result.', group: 'subagents', toggleable: true },
  { name: TOOL_STEER_SUBAGENT, label: 'SteerSubagent', description: 'Steer a running background subagent.', group: 'subagents', toggleable: true },
];

/** The full ordered catalog: Core, Design, then the three module subsystems, then Web, Image, GitHub and GitLab, Theme, Artifacts, Subagents, and Team. */
export const FULL_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  ...CORE_TOOL_CATALOG,
  ...DESIGN_TOOL_CATALOG,
  ...MEMORY_TOOL_CATALOG,
  ...COMPASS_TOOL_CATALOG,
  ...BROWSER_TOOL_CATALOG,
  ...WEB_TOOL_CATALOG,
  ...IMAGE_TOOL_CATALOG,
  ...FORGE_TOOL_CATALOG,
  ...THEME_TOOL_CATALOG,
  ...ARTIFACT_TOOL_CATALOG,
  ...SUBAGENT_TOOL_CATALOG,
  ...TEAM_TOOL_CATALOG,
];

/** The native subagent tool names (Phase 5), for the active-set + Tools-panel toggle. */
export const SUBAGENT_PI_TOOL_NAMES: readonly string[] = SUBAGENT_TOOL_CATALOG.map((e) => e.name);

/**
 * The in-process module tool names the gate auto-allows as coordination tools (memory + compass +
 * browser + team). Web tools are excluded — they are in `READ_ONLY_TOOLS`, so the gate's read branch
 * auto-allows them. Team tools (`create_team` and the `team_*` set) perform no writes and no arbitrary
 * shell — they drive the in-process MessageBus/Scratchpad/runner only — so they auto-allow here.
 * `team_record_verification` and `team_read_scratchpad` (when it returns the verification ledger) are the
 * exceptions and stay within that rule: they shell out to read-only `git rev-parse`/`git status` (only in a
 * trusted folder) and read files to compute a tree fingerprint. Auto-allowing them in every mode, plan
 * included, is therefore correct. The team AGENTS' own file/shell tools
 * (Edit/Write/Bash) still route through the central gate normally.
 * Never add `GenerateImage`: this branch allows before the plan-mode check, and it is a paid write.
 */
export const GATEABLE_MODULE_NAMES: ReadonlySet<string> = new Set<string>([
  ...MEMORY_PI_TOOL_NAMES,
  ...COMPASS_PI_TOOL_NAMES,
  ...BROWSER_PI_TOOL_NAMES,
  ...TEAM_MAIN_PI_TOOL_NAMES,
  ...TEAM_AGENT_PI_TOOL_NAMES,
]);
