import { access, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import * as path from 'path';
import { fileURLToPath } from 'url';
import type { ToolCallEvent, ToolCallEventResult, AgentBeforeSettleEvent, SessionBoundaryDraft } from '@earendil-works/pi-coding-agent';
import type { PermissionHandler, CanUseToolContext } from '../permission-handler';
import type { McpToolIdentity } from '../permission-handler/types';
import { PermissionRulesUnreadable } from '../permission-handler/permission-settings';
import type { ControlFilePrompt, PermissionBehavior, PermissionDetail, PermissionFact, PermissionUpdate } from '../../shared/types/permissions';
import { controlFileVerdict, type ControlVerdict } from './control-file-gate';
import { recordControlFileBlock, recordHookInput, type GateDetails } from './gate-details';
import { maskedText } from './known-secret-masking';
import type { MemoryService } from '../memory';
import type { CompassService } from '../compass';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { ModelInfo } from '../../shared/types/settings';
import { FEEDBACK_MARKER, POLICY_BLOCK_MARKER } from '../../shared/types/constants';
import { IGNORED_TOOLS, SUBAGENT_TOOLS, TOOL_EDIT, TOOL_WRITE, TOOL_AGENT, TOOL_GENERATE_IMAGE, TOOL_GLOB, TOOL_GREP, TOOL_IMPORT_ASSET, TOOL_LS, TOOL_READ, TOOL_THEME_SET, TOOL_WEB_FETCH, LIVE_OUTPUT_TOOLS, SHELL_TOOLS, WRITE_TOOLS, FORGE_WRITE_TOOLS, THEME_TOOLS, ARTIFACT_TOOLS, isMcpResourceToolName } from '../../shared/tool-names';
import { themeCallSource, themeImageInput, type ThemeAssetSource } from '../../shared/themes/asset-source';
import { isPlanFilePath } from '../file-below';
import { networkReach } from '../local-links';
import { loadedFileUrl, UNPARSED_FILE_URL } from '../browser/loaded-file-url';
import type { ChatServedFiles } from '../browser/served-files';
import { canonicalPath, localDrivePath, placementThroughDrives } from '../canonical-path';
import { placedReads } from '../mapped-drives';
import { l } from '../l10n';
import { mapPiToolName, normalizeToolInput, denormalizeToolInput, toolCategory } from './tool-normalization';
import { argumentProblemsText, piCheckedArguments, type ToolArgumentsSpec } from './tool-arguments';
import type { ReadOnlyVerdict } from './readonly-shell';
import { provenReadOnlyShell, type ChatMachine } from './proven-shell';
import { readPathCandidates, resolveToCwd } from './tools/search-tools';
import { rootPointerReach } from '../search-walk';
import { browserUploadPath } from './tools/browser-tools';
import { worktreeIsolationBlock, worktreeWriteBlock, type WorktreeIsolation } from './worktree-isolation';
import { writeTargetOf, type UnplacedWrite, type WriteTarget } from './write-target';
import { GATEABLE_MODULE_NAMES } from './tools/tool-catalog';
import { DESIGN_PI_TOOL_NAMES, DESIGN_TOOLS_WITHOUT_FOLDER_WRITES, isDesignToolName } from '../design/rule-set';
import { designToolProjectPaths } from '../design/project-reads';
import { IMPORT_ASSET_PATH_REFUSAL, importAssetProjectPath } from '../design/citations';
import { designFilesWriteBlock, designShellRefusal, designWriteBlock, type DesignScope } from '../design/design-write-rule';
import { agentArtifactFileOf } from '../artifacts/artifact-paths';
import { recordApprovedWrite, type ApprovedArtifactWrite } from '../artifacts/approved-writes';
import { artifactWriteBlock, type ArtifactGateScope } from '../artifacts/artifact-write-rule';
import type { ArtifactPromptInputs } from '../artifacts/session-artifacts';
import { log } from '../logger';
import { userScopeToolNames } from './tools/deferred-tools';
import { browserClosedReason, forgeUnreachableReason, relayedMcpUnreachableReason, themeUnreachableReason, userScopeReach } from '../user-scope';
import { DESIGN_CHAT_THEME_REFUSAL, NESTED_THEME_REFUSAL } from './tools/theme-tool-specs';
import { isForgeTool, type ForgeToolsPort } from './tools/forge-tools';
import type { ForgeApprovalAnswer } from '../../shared/forge/tools';
import { DESIGN_CHAT_FORGE_REFUSAL } from './tools/forge-tool-specs';
import { relayedServerOfTool } from './mcp/relayed-tool-names';
import { englishText, type LocalizedArg, type LocalizedText } from '../../shared/localized-text';
import { visibleText } from '../../shared/visible-text';
import type { DeferrableSnapshot } from './tools/tool-search-tool';
import type { ResourceReadReach } from './mcp/content';
import type { ShellCancelRegistry } from './tools/shell-cancel-registry';
import { describeStoppedBeforeRun } from './tools/cancellable-shell';
import type { ToolCallHookOutcome } from './hooks/dispatch';
import { recordTerminatedCall, type TerminateCause } from './terminated-calls';
import type { DesignPromptInputs } from './agent-start';
import type { AgentTypesNow } from './agent-change-note';

/** A non-aborting signal for gate calls when pi hands us no AbortSignal (`ctx.signal` is optional). */
const NEVER_ABORT: AbortSignal = new AbortController().signal;

const ABORTED_BEFORE_RUN = 'The session was aborted before this tool call could run';

/**
 * Build the `CanUseToolContext` the managers expect. `toolCallId` is pi's native, always-present id.
 * `parentToolUseId` is the spawning `Agent` tool-call id for a nested subagent call (so requestPermission /
 * permissionAutoResolved attach to the subagent card), or `null` for a primary-agent call.
 */
export function buildCanUseToolContext(
  toolCallId: string,
  signal: AbortSignal | undefined,
  parentToolUseId: string | null = null,
  mcpTool?: McpToolIdentity,
): CanUseToolContext {
  return { signal: signal ?? NEVER_ABORT, toolUseID: toolCallId, parentToolUseId, ...(mcpTool ? { mcpTool } : {}) };
}

/** The runtime inputs of the system prompt's sections on the pi path (US-007), resolved per session. */
export interface SystemPromptEnv {
  cwd: string;
  model: string;
  isGitRepo: boolean;
  platform: string;
  shell: string;
  osVersion: string;
  compassEnabled: boolean;
  /** Gates the output-form guidance. Required, not optional: an omitted flag would render the
   *  `/context` preview thinking-on while the live turn runs thinking-off. */
  thinkingDisabled: boolean;
  /** The user's own models, which the model section names by display name and pi model id. */
  userModels?: readonly ModelInfo[];
}

/**
 * The per-panel state the shared Damocles extension routes to, looked up by sessionId. Beyond the
 * permission gate (`permissionHandler`/`isPlanMode`), it carries everything the `before_agent_start`
 * hook needs to assemble the Damocles system prompt and inject memory/compass context: the panel's
 * services, its resolved session model + environment, and a webview-message emitter.
 */
export interface PanelGateContext {
  permissionHandler: PermissionHandler;
  isPlanMode: () => boolean;
  /** The panel's memory service, when one is wired (enabled-check is the caller's). */
  memoryService?: MemoryService;
  /** The panel's compass service, when one is wired. */
  compassService?: CompassService;
  /** The resolved session model id (per-session, model-aware system prompt). */
  getSessionModel: () => string;
  /** Runtime inputs for `assembleDamoclesSystemPrompt`. */
  getSystemPromptEnv: () => SystemPromptEnv;
  /** The workspace memory's project scope files this panel's prompts under: the project of a worktree chat (`identityFolder`). */
  memoryWorkspace: () => string;
  /** The session's deterministic plan-file path, named in the plan-mode system prompt so the model
   *  maintains its plan there. */
  getPlanFilePath: () => string;
  /** Whether the multi-agent Team feature is enabled. Selects whether the team rung appears in the
   *  delivery-mechanism ladder the plan-mode and plan-execution directives carry. */
  isTeamEnabled?: () => boolean;
  /** Emit a webview message from a shared-extension hook (injection chips, etc.). */
  postMessage: (message: ExtensionToWebviewMessage) => void;
  showGateDetails: ShowGateDetails;
  /** True once the hard budget limit stopped the turn; a cache-warming refresh bills against that cap. */
  budgetStopRequested: () => boolean;
  /**
   * Record, as a turn-stopped entry, a call pi ended unexecuted under the run's aborted signal, before listeners get its end.
   * The main chat's own; a nested session writes it from its own extension (`registerAbortSettledCallRecord`).
   */
  recordAbortSettledCall?: (toolCallId: string) => void;
  /** Whether the signed-in account of a provider billed by account is billed by tokens (`cacheWarmingDecision`); absent, it is not known to be. */
  accountBilledByTokens?: (provider: string) => Promise<boolean>;
  /** Called from the `agent_before_settle` boundary: coordinates the background keep-alive (wait for
   *  running subagents and carry their results into one more request) and the plan-mode hold (nudge the
   *  model to call ExitPlanMode if a plan-mode turn ended without it). Returns the entry to append and
   *  continue the run with, or undefined to let the run settle. */
  onBeforeSettle?: (event: AgentBeforeSettleEvent) => Promise<SessionBoundaryDraft | undefined>;
  /**
   * Whether an `mcp__…` tool is annotated read-only (US-014.4). The panel reads it live off the MCP
   * client; a nested subagent/team agent supplies the FROZEN classifier from its per-spawn
   * `NestedMcpToolset` snapshot, so both get the same auto-allow-vs-prompt behaviour. Optional only
   * because a caller with no MCP at all (empty snapshot, MCP disabled) has nothing to classify —
   * absent ⇒ every `mcp__*` call routes to `canUseTool`, which is the fail-closed direction.
   */
  isMcpReadOnly?: (piToolName: string) => boolean;
  /**
   * The server and raw tool name behind an `mcp__…` tool, from the same descriptors as `isMcpReadOnly`,
   * which `mcp__` settings rules match. Absent, or undefined for a name with no descriptor, leaves only a
   * rule spelling the exact pi name able to match it.
   */
  mcpToolIdentity?: (piToolName: string) => McpToolIdentity | undefined;
  /**
   * Whether the definition pi runs under `piToolName` in this session is Damocles' or pi's own (`ownedByDamocles`); a pi
   * extension's tool is judged as an unknown tool whatever name it takes. Absent: decided by the name.
   */
  ownTool?: (piToolName: string) => boolean;
  /** The definition pi runs under `piToolName` in this session, whose parameters a PreToolUse hook's rewrite must fit. Absent: none is known. */
  toolDefinition?: (piToolName: string) => ToolArgumentsSpec | undefined;
  /** This panel's deferrable universe for `ToolSearch`; absent for subagents (no deferral). */
  deferrableTools?: () => DeferrableSnapshot;
  /**
   * The signal of the user send whose run pi is starting, which a Stop, a replacement or a disposal aborts; undefined for a
   * run no send started. pi gives `before_agent_start` no abort signal of its own. Absent for nested agents.
   */
  startingRunSignal?: () => AbortSignal | undefined;
  /**
   * How `read_mcp_resource` reaches this panel's agent now, for a resource link in a result from `server`.
   * The folder's MCP tools serve every panel in it and ask this per call; absent for nested agents, whose
   * frozen toolset answers itself.
   */
  mcpResourceReach?: (server: string) => Promise<ResourceReadReach>;
  /** Load deferred tools into this panel's active set — synchronous, called inside `ToolSearch.execute`. */
  activateDeferredTools?: (names: string[]) => void;
  /**
   * The panel's turn checkpoint. A nested agent passes its parent panel's, so its file changes never
   * land before the parent turn's baseline. Absent means no checkpoints to wait for.
   */
  checkpointBaseline?: CheckpointBaselineGate;
  /**
   * This context's handle on the panel's shell cancel store, delivering a note to the agent this gate
   * serves. The gate opens a call's entry as it starts deciding, so a Stop reaches the call before it runs.
   */
  shellCancel: ShellCancelRegistry;
  /** D62: set while the chat works in its chat worktree; read per call, since a hand-off moves the chat. */
  worktreeIsolation?: () => WorktreeIsolation | undefined;
  /** A design chat's posture (PD-4, PD-25), for it and every agent it starts; read per call. */
  designScope?: () => DesignScope | undefined;
  /** Which artifacts the chat and every agent it starts may write, or why none; read per call. Absent: none. */
  artifactScope?: () => ArtifactGateScope;
  /** The chat's GitHub and GitLab tools: their target before rules match, a write's card before it asks. Absent: none run. */
  forgeTools?: ForgeToolsPort;
  /** The design sections' inputs (a design chat's folder and rule set, a parent's own link), read per turn. */
  designPrompt?: () => DesignPromptInputs;
  /** The artifacts sections' inputs, read per turn from the chat's branch; undefined: the chat writes no artifacts. */
  artifactsPrompt?: (branch: readonly unknown[]) => Promise<ArtifactPromptInputs | undefined>;
  /** The subagent types the session's Agent tool was described with and the ones it can spawn now, read per prompt. Absent: no note. */
  agentTypes?: () => AgentTypesNow;
  /**
   * The machine the chat's tools run on, which proving a shell command read-only and placing a file tool's path read. Absent:
   * no network host is the chat's and no PowerShell program lookup can pass, so only the fail-closed answers remain.
   */
  machine?: ChatMachine;
  /**
   * The chat's served roots and the folders it was granted, shared by its nested agents: a browser load of a file page outside
   * them asks, and the call the gate lets run grants the page's folder. Absent: no outside page asks, and the tool refuses it.
   */
  browserFiles?: Pick<ChatServedFiles, 'folderAsk' | 'grantedFile' | 'grantRefusal' | 'grant'>;
  /** Why a theme tool's asset source cannot be used now (web search or image generation off), read per call. Absent: none is refused here. */
  themeSourceRefusal?: (source: ThemeAssetSource) => string | undefined;
}

/** What the gate needs of a panel's turn checkpoint. */
export interface CheckpointBaselineGate {
  /** The folder the checkpoint captures; an Edit or Write outside it never waits. */
  readonly folder: string;
  /** Resolves once the current turn has its baseline, the bounded wait ran out, or `signal` aborted. Never rejects. */
  wait(signal: AbortSignal, toolName: string): Promise<void>;
}

/**
 * Tools whose interaction is owned by their own `execute()` (they drive the managers directly). The
 * gate must NOT route these through `canUseTool` — that would double-prompt. `IGNORED_TOOLS` already
 * covers AskUserQuestion/Enter/Exit-PlanMode.
 */
const GATE_ALLOW_ALWAYS: ReadonlySet<string> = new Set<string>([...IGNORED_TOOLS, ...SUBAGENT_TOOLS]);

/**
 * Ensure a deny reason renders as the existing "denied" card state rather than "failed". The webview
 * derives "denied" from a tool error containing `FEEDBACK_MARKER` (`extractUserDenialFeedback`), so we
 * guarantee the marker is present in every gate block reason (FR-9). Also reused by the ExitPlanMode
 * tool so a rejected plan renders denied + feedback.
 */
export function formatDenyReason(message: string | undefined): string {
  const base = message ?? 'Permission denied';
  if (base.includes(FEEDBACK_MARKER)) return base;
  return `The user doesn't want to proceed with this tool use. The tool use was rejected. ${FEEDBACK_MARKER} ${base}`;
}

/**
 * The counterpart for a block the runtime made on its own — a settings permission rule, plan mode, a
 * read-only agent's toolset, or a configured PreToolUse hook. Renders "denied" exactly like
 * {@link formatDenyReason}, but never claims the user rejected anything: they were not asked, and a
 * model told otherwise stops to consult a human instead of working within the constraint it hit.
 */
export function formatPolicyBlockReason(message: string | undefined): string {
  const base = message ?? 'Blocked by a permission policy';
  if (base.includes(POLICY_BLOCK_MARKER)) return base;
  return `This tool call was blocked automatically and the user was not consulted. ${POLICY_BLOCK_MARKER} ${base}`;
}

/** The slice of a panel's context the gate actually reads. `PanelGateContext` satisfies it; a nested
 *  subagent supplies the same parent handler + a parent-mode reader (inherit-parent-mode). */
export type GatePermissionContext = Pick<PanelGateContext, 'permissionHandler' | 'isPlanMode' | 'isMcpReadOnly' | 'mcpToolIdentity' | 'ownTool' | 'toolDefinition' | 'checkpointBaseline' | 'shellCancel' | 'worktreeIsolation' | 'designScope' | 'artifactScope' | 'machine' | 'forgeTools' | 'browserFiles' | 'themeSourceRefusal'> & {
  /**
   * Apply plan mode's shell rule to this caller in every mode: a command `provenReadOnlyShell` proves
   * read-only auto-runs, any other goes through `canUseTool` (prompt, settings rules, YOLO), and write
   * tools are blocked. Set for a subagent whose resolved toolset contains no write tool.
   */
  readOnlyShell?: boolean;
  /**
   * Where the gate reports a call `canUseTool` let through as running (`toolPending`), since its prompt
   * moved the call's card to awaiting approval. Absent for a team agent: its cards take no status from a
   * prompt, and `toolPending` would land on the chat's own transcript.
   */
  postMessage?: (message: ExtensionToWebviewMessage) => void;
  showGateDetails?: ShowGateDetails;
};

/** Shows what the gate recorded for call `toolUseId` (`gate-details.ts`) on its card while it runs, through the card's own channel. */
export type ShowGateDetails = (toolUseId: string, details: GateDetails) => void;

/** Tools that start agents, which change files the turn's checkpoint must see first. */
const SPAWN_TOOLS: ReadonlySet<string> = new Set<string>([TOOL_AGENT, 'create_team', 'resume_team', 'team_spawn_specialist', 'team_redispatch_specialist']);

/**
 * A write tool's target as the gate placed it (`writeTargetOf`): where it writes on this computer's drives, the artifact
 * file that is, if any, and where it lands through links, 8.3 names and drive letters (`canonicalPath`).
 */
export interface PlacedWrite {
  readonly local: string;
  readonly artifact: ApprovedArtifactWrite['file'] | undefined;
  readonly canonical: string;
}

/** Whether a call may change `folder` and so must wait for the turn's checkpoint baseline (docs/invariants.md "Checkpoints"). */
export function waitsForCheckpointBaseline(piToolName: string, input: Record<string, unknown>, isMcpReadOnly: ((name: string) => boolean) | undefined, folder: string | readonly string[], shellVerdict?: ReadOnlyVerdict, write?: PlacedWrite, designChat = false, foreign = false): boolean {
  const damoclesName = mapPiToolName(piToolName);
  if (foreign || SPAWN_TOOLS.has(damoclesName)) return true;
  if (WRITE_TOOLS.has(damoclesName)) {
    const filePath = normalizeToolInput(piToolName, input)['file_path'];
    if (typeof filePath !== 'string' || !filePath) return true;
    const folders = typeof folder === 'string' ? [folder] : folder;
    return write !== undefined && !isPlanFilePath(write.local) && write.artifact === undefined && [write.local, write.canonical].some((target) => folders.some((at) => isInsideFolder(target, at)));
  }
  if (damoclesName === TOOL_IMPORT_ASSET) return designChat;
  if (DESIGN_PI_TOOL_NAMES.has(damoclesName)) return !DESIGN_TOOLS_WITHOUT_FOLDER_WRITES.has(damoclesName);
  const category = toolCategory(damoclesName);
  if (category === 'read') return false;
  if (damoclesName.startsWith('mcp__')) return !(isMcpReadOnly?.(damoclesName) ?? false);
  if (GATE_ALLOW_ALWAYS.has(damoclesName) || GATEABLE_MODULE_NAMES.has(damoclesName) || isForgeTool(damoclesName) || THEME_TOOLS.has(damoclesName) || ARTIFACT_TOOLS.has(damoclesName)) return false;
  if (category === 'shell') return shellVerdict?.readOnly !== true;
  return true;
}

function isInsideFolder(target: string, folder: string): boolean {
  const rel = path.relative(folder, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** What the gate reads off the host thread about a call as its PreToolUse hooks left it, once, for every check to share. */
export interface CallFacts {
  /** A shell call's `provenReadOnlyShell` verdict. */
  readonly shellVerdict?: ReadOnlyVerdict;
  /** The path of a file tool may reach a network host the chat does not live on (`networkReach`): no check touches it. */
  readonly reachesNetwork: boolean;
  /** The hosts those paths name by spelling or through a link, each once. */
  readonly networkHosts: readonly string[];
  /**
   * One of those paths may reach a host none of them names: a device path, a link to one, a server with an `@` WebDAV does not
   * read, a network drive whose server cannot be read, or a `file:` URL naming no path.
   */
  readonly unplacedReach: boolean;
  /** Those paths as the input names them (a browser load's URL as written), each once. */
  readonly networkPaths: readonly string[];
  /** The one path that reaches is where a search's repository `.git` file points (`rootPointerReach`), which the search never opens. */
  readonly repositoryPointer?: true;
  /**
   * A browser load of a file page outside the chat's roots and granted folders: the file, the folder as the page names it, and
   * its root: its canonical path, or for a path that may reach a network host the folder as written, which nothing touches until
   * the call may run.
   */
  readonly outsidePage?: { readonly file: string; readonly folder: string; readonly root: string };
  /** Why the folder of such a page is never granted: the gate blocks the call with it and asks nothing. */
  readonly pageRefusal?: string;
  /** The file of a browser load under a folder the chat was granted, which `Read` rules decide too. */
  readonly grantedPage?: string;
}

type Reach = NonNullable<Awaited<ReturnType<typeof networkReach>>>;

const LOCAL_FACTS: CallFacts = { reachesNetwork: false, networkHosts: [], unplacedReach: false, networkPaths: [] };
const NO_NETWORK_HOSTS: ReadonlySet<string> = new Set();
const UNKNOWN_MACHINE: ChatMachine = { platform: process.platform, allowedNetworkHosts: () => Promise.resolve(NO_NETWORK_HOSTS) };
const BROWSER_URL_TOOLS: ReadonlySet<string> = new Set(['BrowserOpen', 'BrowserNavigate', 'BrowserTabs']);
const UNPLACED_FILE = Symbol('unplaced file');

/**
 * The paths a tool opens or searches, each as its input names it (`written`) and as the absolute path it opens (`path`), `read`
 * when it opens them as pi's Read does; undefined for a tool that names none. A file tool's path resolves as pi resolves it
 * (`resolveToCwd`), a browser upload's as the tool does (`browserUploadPath`), and a browser load's as Chrome opens it
 * (`loadedFile`), which may name no path (`unplaced`, the URL as written).
 */
function filePathsOf(name: string, input: Record<string, unknown>, cwd: () => string): { paths: readonly { written: string; path: string }[]; read: boolean } | { unplaced: string } | undefined {
  const named = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
  const paths = (read: boolean, resolved: (written: string) => string | undefined, ...values: unknown[]) => {
    const found = values.map(named).flatMap((written) => {
      const opened = written === undefined ? undefined : resolved(written);
      return opened === undefined ? [] : [{ written: written!, path: opened }];
    });
    return found.length === 0 ? undefined : { paths: found, read };
  };
  const tool = (written: string): string => resolveToCwd(written, cwd());
  if (name === TOOL_READ) return paths(true, tool, input['file_path']);
  if (name === TOOL_GREP || name === TOOL_GLOB || name === TOOL_LS) return paths(false, tool, named(input['path']) ?? '.');
  // ImportAsset's `file` reads as a Read of that path does, its `path` the one project file `importAssetProjectPath` names; its `url` is no file.
  if (name === TOOL_IMPORT_ASSET) return paths(true, tool, input['file']) ?? paths(false, (written) => importAssetProjectPath(written, cwd()), input['path']);
  if (name === TOOL_THEME_SET) {
    const source = themeCallSource(input);
    return source !== undefined && 'kind' in source && source.kind === 'file' ? paths(true, tool, source.file) : undefined;
  }
  if (WRITE_TOOLS.has(name)) return paths(false, tool, named(input['file_path']) ?? input['path']);
  // the tool refuses the whole call when any path is relative, so only absolute ones are opened
  if (name === 'BrowserUpload') return Array.isArray(input['paths']) ? paths(false, browserUploadPath, ...input['paths']) : undefined;
  const url = browserLoadUrl(name, input);
  const file = url === undefined ? undefined : loadedFile(url);
  if (file === undefined) return undefined;
  return file === UNPLACED_FILE ? { unplaced: url! } : { paths: [{ written: url!, path: file }], read: false };
}

/** The address a BrowserOpen, BrowserNavigate or BrowserTabs new tab loads; BrowserTabs loads its url only when it opens a new tab. */
function browserLoadUrl(name: string, input: Record<string, unknown>): string | undefined {
  const url = input['url'];
  return BROWSER_URL_TOOLS.has(name) && (name !== 'BrowserTabs' || input['action'] === 'new') && typeof url === 'string' && url !== '' ? url : undefined;
}

/**
 * The page facts of a browser load: a page under a granted folder, or one outside the roots and every grant with the folder a
 * run grants, or why that folder is never granted. A folder is judged as written and, unless its path may reach a network host
 * (nothing is touched there before the user's answer), as its canonical path, so a link or an 8.3 name cannot lead a grant
 * into a folder the spelling hides.
 */
async function browserPageFacts(name: string, input: Record<string, unknown>, files: NonNullable<GatePermissionContext['browserFiles']>, reachesNetwork: boolean): Promise<Pick<CallFacts, 'outsidePage' | 'pageRefusal' | 'grantedPage'> | undefined> {
  const url = browserLoadUrl(name, input);
  if (url === undefined) return undefined;
  const granted = files.grantedFile(url);
  if (granted !== undefined) return { grantedPage: granted };
  const ask = files.folderAsk(name, url);
  if (ask === undefined) return undefined;
  if ('refused' in ask) return { pageRefusal: ask.refused };
  const [judged] = await placedReads().settleInWaves([(queries) => (reachesNetwork ? localDrivePath(ask.folder, queries) : canonicalPath(ask.folder, queries))]);
  const refused = files.grantRefusal(judged!, !reachesNetwork);
  return refused !== undefined ? { pageRefusal: refused } : { outsidePage: { file: ask.file, folder: ask.folder, root: reachesNetwork ? ask.folder : judged! } };
}

/**
 * The file Chrome opens for a browser load of url (`loadedFileUrl`, which the browser tools read too): a file: URL's path as
 * `fileURLToPath` gives it, resolved, with no other normalisation. undefined for a load of no file; UNPLACED_FILE for a file: URL
 * that names no path or that the parser rejects.
 */
function loadedFile(url: string): string | typeof UNPLACED_FILE | undefined {
  const loaded = loadedFileUrl(url);
  if (loaded === undefined) return undefined;
  if (loaded === UNPARSED_FILE_URL) return UNPLACED_FILE;
  try {
    return path.resolve(fileURLToPath(loaded));
  } catch (err) {
    // a path Node cannot give: not absolute, an encoded separator, a host off win32, or percent-encoding that is not UTF-8
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_INVALID_FILE_URL_PATH' || code === 'ERR_INVALID_FILE_URL_HOST' || err instanceof URIError) return UNPLACED_FILE;
    throw err;
  }
}

/**
 * What pi's Read of `requested` may reach. pi opens the first of its names (`readPathCandidates`) that exists, and Windows follows
 * a link at any segment but the last while it answers whether a name exists, so each name is placed before it is probed, a name
 * that may reach is never probed, and the names after it count too, since pi tries them when it is missing.
 */
async function readReach(requested: string, allowed: ReadonlySet<string>): Promise<Reach | null> {
  const reaches: Reach[] = [];
  for (const candidate of readPathCandidates(requested)) {
    const reach = await networkReach(candidate, allowed);
    if (reach !== null) reaches.push(reach);
    else if (await access(candidate).then(() => true, () => false)) break;
  }
  return reaches.length === 0 ? null : { hosts: reaches.flatMap((reach) => reach.hosts), unplaced: reaches.some((reach) => reach.unplaced) };
}

/**
 * The facts of call `name` with normalized `input`. A file tool's path resolves as the tool resolves it, a Read's as `readReach`; a
 * search's also reaches where its repository's `.git` file points (`rootPointerReach`); a browser load of a file page is placed
 * against the chat's roots and granted folders (`files`).
 */
export async function callFactsOf(name: string, input: Record<string, unknown>, machine: ChatMachine, cwd: () => string, files?: GatePermissionContext['browserFiles']): Promise<CallFacts> {
  const facts = await networkFactsOf(name, input, machine, cwd);
  const page = files === undefined ? undefined : await browserPageFacts(name, input, files, facts.reachesNetwork);
  return page === undefined ? facts : { ...facts, ...page };
}

async function networkFactsOf(name: string, input: Record<string, unknown>, machine: ChatMachine, cwd: () => string): Promise<CallFacts> {
  if (SHELL_TOOLS.has(name)) return { ...LOCAL_FACTS, shellVerdict: await provenReadOnlyShell(name, input, machine, cwd()) };
  if (process.platform !== 'win32') return LOCAL_FACTS;
  const file = filePathsOf(name, input, cwd);
  if (file === undefined) return LOCAL_FACTS;
  if ('unplaced' in file) return { reachesNetwork: true, networkHosts: [], unplacedReach: true, networkPaths: [file.unplaced] };
  const allowed = await machine.allowedNetworkHosts();
  const hosts = new Set<string>();
  const reaching = new Set<string>();
  let unplaced = false;
  let pointed = false;
  const add = (written: string, reach: Reach): void => {
    reaching.add(written);
    unplaced ||= reach.unplaced;
    for (const host of reach.hosts) hosts.add(host);
  };
  for (const { written, path: requested } of file.paths) {
    const reach = file.read ? await readReach(requested, allowed) : await networkReach(requested, allowed);
    if (reach !== null) add(written, reach);
    // the walk never follows its root repository's `.git` pointer off these hosts, so the card names where it leads
    else if (name === TOOL_GREP || name === TOOL_GLOB) {
      const pointer = await rootPointerReach(requested, () => Promise.resolve(allowed));
      if (pointer !== undefined) {
        add(pointer.written, pointer.reach);
        pointed = true;
      }
    }
  }
  return { reachesNetwork: reaching.size > 0, networkHosts: [...hosts], unplacedReach: unplaced, networkPaths: [...reaching], ...(pointed ? { repositoryPointer: true as const } : {}) };
}

/**
 * The card of a call whose path may reach a network host: the action, the paths as written and the hosts they name, and that
 * opening them sends the user's Windows sign-in there. With no host it says the place is unknown, and with a path it cannot place
 * beside named hosts it adds "possibly another computer". Undefined for a tool whose prompt has a view of its own (GenerateImage).
 */
function networkPathDetail(name: string, facts: CallFacts): PermissionDetail | undefined {
  // the agent spells the paths and their hosts, so a bidi or control character shows as its escape
  const hosts = facts.networkHosts.map(visibleText);
  const paths = facts.networkPaths.map(visibleText);
  const unplaced = facts.unplacedReach;
  const several = paths.length > 1;
  // "a", "a and b", "a, b and c"
  const named = hosts.length <= 1 ? hosts[0] : l('{0} and {1}', hosts.slice(0, -1).join(', '), hosts[hosts.length - 1]!);
  const place = named !== undefined && unplaced ? l('{0} and possibly another computer', named) : named;
  if (facts.repositoryPointer) return repositoryPointerDetail(paths, hosts, unplaced, place);
  const title = networkPathTitle(name, place, several);
  if (title === undefined) return undefined;
  const pathFact: PermissionFact = { label: pathLabel(name, several), value: paths.join('\n') };
  if (place === undefined) {
    return {
      title,
      subtitle: several ? l('opening them may send your Windows sign-in to other computers') : l('opening it may send your Windows sign-in to another computer'),
      facts: [pathFact],
      approvedStatus: l('Allowed once. Your Windows sign-in may go to another computer.'),
    };
  }
  const computers: PermissionFact = unplaced
    ? { label: l('Computers'), value: hosts.join(', '), note: l('and possibly another') }
    : { label: hosts.length > 1 ? l('Computers') : l('Computer'), value: hosts.join(', ') };
  return { title, subtitle: networkPathSubtitle(several, hosts.length > 1, unplaced), facts: [pathFact, computers], approvedStatus: l('Allowed once. Your Windows sign-in goes to {0}.', place) };
}

// several: more than one path; severalHosts: they name more than one host; unplaced: one may reach a host none names
function networkPathSubtitle(several: boolean, severalHosts: boolean, unplaced: boolean): LocalizedText {
  if (unplaced) return several ? l('opening them may send your Windows sign-in to other computers') : l('opening it may send your Windows sign-in to other computers');
  if (several) return severalHosts ? l('opening them sends your Windows sign-in to those computers') : l('opening them sends your Windows sign-in to that computer');
  return severalHosts ? l('opening it sends your Windows sign-in to those computers') : l('opening it sends your Windows sign-in to that computer');
}

function pathLabel(name: string, several: boolean): LocalizedText {
  if (name === TOOL_GREP || name === TOOL_GLOB || name === TOOL_LS) return l('Folder');
  if (BROWSER_URL_TOOLS.has(name)) return l('URL');
  return several ? l('Files') : l('File');
}

/**
 * The card of a browser load of a file page outside the chat's folders: the action, the file and the folder a yes serves to the
 * chat, whose every file and subfolder the page can read until the chat closes. A page that may also reach a network host gets
 * that card (`network`) with the folder added, so one prompt answers both.
 */
function outsideFolderDetail(name: string, page: NonNullable<CallFacts['outsidePage']>, network: PermissionDetail | undefined): PermissionDetail {
  const root = visibleText(page.root);
  if (network !== undefined) {
    const folder: PermissionFact = { label: l('Folder served'), value: root, note: l('the page can read every file in it and its subfolders until the chat closes') };
    return { ...network, facts: [...(network.facts ?? []), folder], approvedStatus: l('{0} This chat\'s browser serves {1} until the chat closes.', network.approvedStatus ?? '', root) };
  }
  const title = name === 'BrowserNavigate' ? l('Go to a page outside this chat\'s folders?') : name === 'BrowserTabs' ? l('Open a tab with a page outside this chat\'s folders?') : l('Open a page outside this chat\'s folders?');
  return {
    title,
    subtitle: l('the page can read every file in its folder and its subfolders until the chat closes'),
    facts: [{ label: l('File'), value: visibleText(page.file) }, { label: l('Folder served'), value: root }],
    approvedStatus: l('Allowed. This chat\'s browser serves {0} until the chat closes.', root),
  };
}

/** The card of a search whose repository's `.git` file points off this computer: nothing is opened there, so approving sends no sign-in. */
function repositoryPointerDetail(paths: readonly string[], hosts: readonly string[], unplaced: boolean, place: LocalizedArg | undefined): PermissionDetail {
  const pointerFact: PermissionFact = { label: l('Repository'), value: paths.join('\n') };
  const subtitle = l('its .git file points there; Damocles does not open it, so that repository\'s exclude file is not applied');
  if (place === undefined) {
    return { title: l('Search a folder whose repository points to another computer?'), subtitle, facts: [pointerFact], approvedStatus: l('Allowed once. Nothing is opened on another computer.') };
  }
  const computers: PermissionFact = unplaced
    ? { label: l('Computers'), value: hosts.join(', '), note: l('and possibly another') }
    : { label: hosts.length > 1 ? l('Computers') : l('Computer'), value: hosts.join(', ') };
  return { title: l('Search a folder whose repository points to {0}?', place), subtitle, facts: [pointerFact, computers], approvedStatus: l('Allowed once. Nothing is opened on {0}.', place) };
}

// several: the call names more than one path that may reach a host
function networkPathTitle(name: string, place: LocalizedArg | undefined, several: boolean): LocalizedText | undefined {
  switch (name) {
    case TOOL_READ:
    case TOOL_IMPORT_ASSET:
    case TOOL_THEME_SET:
      return place === undefined ? l('Read a file that may be on another computer?') : l('Read a file on {0}?', place);
    case TOOL_GREP:
    case TOOL_GLOB:
      return place === undefined ? l('Search files that may be on another computer?') : l('Search files on {0}?', place);
    case TOOL_LS:
      return place === undefined ? l('List a folder that may be on another computer?') : l('List a folder on {0}?', place);
    case TOOL_EDIT:
    case TOOL_WRITE:
      return place === undefined ? l('Change a file that may be on another computer?') : l('Change a file on {0}?', place);
    case 'BrowserUpload':
      if (place === undefined) return several ? l('Upload files that may be on other computers?') : l('Upload a file that may be on another computer?');
      return several ? l('Upload files from {0}?', place) : l('Upload a file from {0}?', place);
    default:
      if (!BROWSER_URL_TOOLS.has(name)) return undefined;
      return place === undefined ? l('Open a page that may be on another computer?') : l('Open a page on {0}?', place);
  }
}

/**
 * PreToolUse hooks plugged into the single gate handler (Section 3.3). `run` executes the configured
 * `tool_call` hooks for this event (null when none match; an abort of `signal` kills them and reports the
 * chain aborted); `onDecision` raises the transparency notice when a hook force-allows or blocks. Built
 * per tool-call by the extension wiring, which owns the panel's webview emitter. Absent when no
 * `tool_call` hook is configured, so the gate path stays zero-cost (FR-14).
 */
export interface PreToolUseHookGate {
  run: (event: ToolCallEvent, signal: AbortSignal | undefined) => Promise<ToolCallHookOutcome>;
  /** `terminate` is the hook's opt-in to ending the whole turn, not just this call — the notice must say
   *  so, because pi's terminate path settles the turn normally and leaves no other signal. */
  onDecision: (toolName: string, decision: 'allow' | 'deny', reason: string | undefined, terminate: boolean) => void;
  /** Surface any hook `systemMessage`(s) to the user (FR-16 transparency), independent of the decision. */
  notify: (messages: readonly string[]) => void;
  /**
   * Stash a hook's `additionalContext` for delivery on the matching tool result. pi's `tool_call` return
   * can only block (not inject context), so context is carried to the PostToolUse path keyed by toolCallId.
   * Called only on a proceed path (the tool will actually run), so a blocked tool leaves no orphan entry.
   */
  stashContext: (toolCallId: string, context: string) => void;
}

/**
 * The fail-closed answer for a tool call the gate cannot decide: blocked, whatever the tool. A read is
 * not exempt, because a settings deny or ask rule may name the file it reads, and an undecided check
 * cannot show that none does. Never terminating, so the model can re-plan.
 */
/** The session a gated call belongs to. `recordsTerminated`: its run reads the terminating blocks (`terminated-calls.ts`). */
export interface GateSession {
  readonly id: string;
  readonly recordsTerminated?: true;
}

export function gateErrorFallback(): ToolCallEventResult {
  return { block: true, reason: formatPolicyBlockReason('This tool could not be approved, so it was blocked by default for safety.') };
}

/**
 * The central permission gate: pi `tool_call` event → Damocles `PermissionHandler.canUseTool`. Runs in
 * the shared Damocles extension, routed to the right panel by sessionId. Returns a `ToolCallEventResult`
 * (`{ block, reason }`) to deny, or `undefined` to allow.
 *
 * It changes `event.input` only to apply a PreToolUse hook's rewrite, as pi would have made it. Native pi
 * tools execute with their raw input (`{ path }`, not the normalized `{ file_path }`), so only a
 * normalized COPY is handed to `canUseTool`. The managers never
 * rewrite values in Phase 2, so there is nothing to propagate back.
 *
 * `parentToolUseId` is non-null for a nested subagent's tool call (inherit-parent-mode gating): it is the
 * spawning `Agent` tool-call id, threaded into the approval flow so prompts attach to the subagent card.
 *
 * `session` keys the call's control-file block and a hook's rewrite (`gate-details.ts`); without it neither is recorded or shown on the card.
 */
export async function runPermissionGate(
  event: ToolCallEvent,
  panel: GatePermissionContext,
  signal: AbortSignal | undefined,
  parentToolUseId: string | null = null,
  preToolUse?: PreToolUseHookGate,
  session?: GateSession,
): Promise<ToolCallEventResult | undefined> {
  // Opened at entry because pi emits `tool_execution_start`, which shows the card's Stop, before this gate runs.
  const stopSignal = LIVE_OUTPUT_TOOLS.has(mapPiToolName(event.toolName)) ? panel.shellCancel.admit(event.toolCallId, signal) : undefined;
  try {
    const result = await decideToolCall(event, panel, signal, parentToolUseId, preToolUse, stopSignal, session);
    if (stopSignal && result?.block) panel.shellCancel.releaseAdmitted(event.toolCallId);
    return result;
  } catch (err) {
    if (stopSignal) panel.shellCancel.releaseAdmitted(event.toolCallId);
    // Settings rules that cannot be known decide nothing, so a call whose verdict reads them is blocked, whatever the tool.
    if (err instanceof PermissionRulesUnreadable) return { block: true, reason: formatPolicyBlockReason(englishText(err.text)) };
    throw err;
  }
}

/** `stopSignal` aborts when the user stops this shell call; such a call is blocked, never run and never prompted for. */
async function decideToolCall(
  event: ToolCallEvent,
  panel: GatePermissionContext,
  signal: AbortSignal | undefined,
  parentToolUseId: string | null,
  preToolUse: PreToolUseHookGate | undefined,
  stopSignal: AbortSignal | undefined,
  session: GateSession | undefined,
): Promise<ToolCallEventResult | undefined> {
  const damoclesName = mapPiToolName(event.toolName);
  // pi keeps no `terminate` on the result it stores, so the run's outcome reads it from this record.
  const terminating = (reason: string, cause: TerminateCause): ToolCallEventResult => {
    if (session?.recordsTerminated === true) recordTerminatedCall(session.id, { toolCallId: event.toolCallId, toolName: damoclesName, cause });
    return { block: true, reason, terminate: true };
  };
  const category = toolCategory(damoclesName);
  // A pi extension's tool under a name of Damocles' is an unknown tool: its strings are checked and it takes the approval flow.
  const foreign = panel.ownTool === undefined ? undefined : !panel.ownTool(event.toolName);
  // Read-only-annotated MCP tools auto-allow like reads; non-read MCP tools hit full approval (US-014.4).
  const isMcp = damoclesName.startsWith('mcp__');
  const mcpReadOnly = isMcp && foreign !== true && (panel.isMcpReadOnly?.(damoclesName) ?? false);
  // A design chat's extension tool and MCP call that is not read-only (PD-25): no hook, YOLO or allow rule approves it, and a deny rule denies it.
  const onlyUserApproves = (foreign === true || (isMcp && !mcpReadOnly)) && panel.designScope?.() !== undefined;

  // PreToolUse hooks run INSIDE the single gate handler, before the gate decides (Section 3.3). `allow`
  // skips the gate entirely (force-allow); `deny`/exit-2 blocks; `updatedInput` mutates `event.input` in
  // place (denormalized to pi's shape, then checked and coerced against the tool's parameters as pi does,
  // a rewrite that does not fit blocking) so the gate + the tool both see the rewrite; `ask`/none falls
  // through. An infra failure (spawn/timeout) is fail-closed for write, shell, extension and non-read-only MCP tools. All bounded to tools
  // the user wrote a hook for; both force-allow and block raise the transparency notice.
  // A PreToolUse hook's `additionalContext` (when the tool will proceed) is delivered on the matching
  // tool result — pi's `tool_call` return can't inject context. Stamped on any "tool proceeds" path.
  let pendingContext: string | undefined;
  // Ends the PreToolUse hooks, the approval prompt and the checkpoint wait on a Stop as well as on a run abort.
  const callSignal = stopSignal ? AbortSignal.any([signal ?? NEVER_ABORT, stopSignal]) : signal;
  // The user acted, so this is a user rejection: no policy wording, no `terminate` (the turn goes on),
  // and never the note, which already reached the agent as a user message.
  const stoppedByUser = (): ToolCallEventResult | undefined => {
    if (!stopSignal?.aborted) return undefined;
    const cancellation = panel.shellCancel.takeCancellation(event.toolCallId) ?? {};
    return { block: true, reason: formatDenyReason(describeStoppedBeforeRun(cancellation)) };
  };
  // A wait `callSignal` ended blocks as an aborted approval prompt does: the user's Stop, else an unasked deny.
  const abortedWhileWaiting = (): ToolCallEventResult =>
    stoppedByUser() ?? { block: true, reason: formatPolicyBlockReason(ABORTED_BEFORE_RUN) };
  // The chat's hosts, read once per decision for every check that places a path.
  const machine = panel.machine ?? UNKNOWN_MACHINE;
  let hosts: Promise<ReadonlySet<string>> | undefined;
  const allowedHosts = (): Promise<ReadonlySet<string>> => (hosts ??= machine.allowedNetworkHosts());
  // Read first where every hook has run, so each check judges the input as it runs.
  let facts: Promise<CallFacts> | undefined;
  const callFacts = (): Promise<CallFacts> => (facts ??= callFactsOf(
    damoclesName, normalizeToolInput(event.toolName, event.input as Record<string, unknown>), { ...machine, allowedNetworkHosts: allowedHosts }, () => panel.permissionHandler.sessionCwd(), panel.browserFiles));
  // A write tool's one target (`writeTargetOf`), placed once where every hook has run, for the write rules and the call's run.
  let writing: Promise<WriteTarget | UnplacedWrite | undefined> | undefined;
  const writeTarget = (): Promise<WriteTarget | UnplacedWrite | undefined> => (writing ??= WRITE_TOOLS.has(damoclesName)
    ? callFacts().then((known) => writeTargetOf(normalizeToolInput(event.toolName, event.input as Record<string, unknown>), panel.permissionHandler.sessionCwd(), known.reachesNetwork, allowedHosts))
    : Promise.resolve(undefined));
  // A write tool's target as it runs, its artifact file and where it lands read off the host thread; undefined for one on another computer.
  const placedWrite = async (): Promise<PlacedWrite | undefined> => {
    const placed = await writeTarget();
    if (placed === undefined || !('local' in placed)) return undefined;
    const [artifact, canonical] = await placedReads().settle((queries) => [agentArtifactFileOf(placed.local, queries), canonicalPath(placed.local, queries, placementThroughDrives)] as const);
    return { local: placed.local, artifact, canonical };
  };
  // Every allow path funnels here, after approval, so the approval prompt's time counts toward the baseline.
  // A page outside the chat's folders is granted its folder here, whichever answer let it run: the user's, a rule's, YOLO's or a hook's.
  const proceed = async (): Promise<ToolCallEventResult | undefined> => {
    const page = BROWSER_URL_TOOLS.has(damoclesName) ? await callFacts() : undefined;
    if (page?.pageRefusal !== undefined) return { block: true, reason: formatPolicyBlockReason(page.pageRefusal) };
    const write = WRITE_TOOLS.has(damoclesName) ? await placedWrite() : undefined;
    const checkpoint = panel.checkpointBaseline;
    // as written and as it resolves, read only for a write that may land in it
    const folder = checkpoint === undefined || write === undefined ? checkpoint?.folder : [checkpoint.folder, await placedReads().settle((queries) => canonicalPath(checkpoint.folder, queries, placementThroughDrives))];
    if (checkpoint && folder !== undefined && waitsForCheckpointBaseline(event.toolName, event.input as Record<string, unknown>, panel.isMcpReadOnly, folder, (await callFacts()).shellVerdict, write, panel.designScope?.() !== undefined, foreign === true)) {
      await checkpoint.wait(callSignal ?? NEVER_ABORT, mapPiToolName(event.toolName));
      if (callSignal?.aborted) return abortedWhileWaiting();
    }
    const stopped = stoppedByUser();
    if (stopped) return stopped;
    if (pendingContext && preToolUse) preToolUse.stashContext(event.toolCallId, pendingContext);
    if (page?.outsidePage) {
      const root = page.reachesNetwork ? await networkRoot(page.outsidePage.root) : { root: page.outsidePage.root };
      if ('refused' in root) return { block: true, reason: formatPolicyBlockReason(root.refused) };
      panel.browserFiles?.grant(page.outsidePage.folder, root.root);
    }
    if (write !== undefined && session !== undefined) await recordApprovedWrite(session.id, event.toolCallId, write.local, write.artifact);
    return undefined;
  };
  // A network folder is resolved only once the call may run, off the host thread, and judged again as the real path it serves from.
  const networkRoot = async (folder: string): Promise<{ readonly root: string } | { readonly refused: string }> => {
    let real: string;
    try {
      real = await realpath(folder);
    } catch (err) {
      return { refused: `${folder} could not be read (${(err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))}), so it is not served.` };
    }
    const refused = panel.browserFiles?.grantRefusal(real, true);
    return refused === undefined ? { root: real } : { refused };
  };

  // The control files (docs/permissions.md "Control files"), judged once on the input as the hooks left it.
  let control: Promise<ControlVerdict> | undefined;
  const controlCheck = (): Promise<ControlVerdict> => (control ??= GATE_ALLOW_ALWAYS.has(damoclesName) && foreign !== true
    ? Promise.resolve(undefined)
    : callFacts().then(async (facts) => {
      const bash = panel.machine?.shellPath?.();
      const commandPrefix = panel.machine?.commandPrefix?.();
      const shellEnv = SHELL_TOOLS.has(damoclesName) ? await panel.machine?.shellEnvironment?.() : undefined;
      return controlFileVerdict(
        damoclesName,
        normalizeToolInput(event.toolName, event.input as Record<string, unknown>),
        panel.permissionHandler.sessionCwd(),
        { ...(facts.shellVerdict ? { shellVerdict: facts.shellVerdict } : {}), ...(bash !== undefined ? { bash } : {}), ...(commandPrefix !== undefined ? { commandPrefix } : {}), ...(shellEnv !== undefined ? { shellEnv } : {}), mcpReadOnly, ...(foreign !== undefined ? { foreign } : {}) },
      );
    }));
  const controlAsk = async (): Promise<ControlFilePrompt | undefined> => {
    const verdict = await controlCheck();
    return verdict !== undefined && 'ask' in verdict ? verdict.ask : undefined;
  };

  const artifactRefusal = async (target: WriteTarget): Promise<string | undefined> => {
    const refused = await artifactWriteBlock(target, panel.artifactScope?.(), panel.readOnlyShell === true);
    return refused === undefined ? undefined : englishText(refused);
  };
  // D62, a design chat's posture, one writer per design file and per artifact file (plan mode and a read-only agent writing none
  // through ImportAsset either), and the theme tools' main-chat rule apply in
  // every mode and before a hook's force-allow, to the input as a hook rewrote it. So do the credential and state files, reads of a
  // credential included. The write rules judge one target (`writeTargetOf`): a write that lands on another host is in no design
  // folder, artifact folder or worktree, so of them only the design chat's posture judges it, without touching it.
  const isolationBlock = async (): Promise<ToolCallEventResult | undefined> => {
    const controlled = await controlCheck();
    if (controlled !== undefined && 'reason' in controlled) {
      if (controlled.block !== undefined && session !== undefined) recordControlFileBlock(session.id, event.toolCallId, controlled.block);
      return { block: true, reason: formatPolicyBlockReason(controlled.reason) };
    }
    const importBlocked = importAssetModeBlock(damoclesName, panel);
    if (importBlocked !== undefined) return { block: true, reason: formatPolicyBlockReason(importBlocked) };
    const design = panel.designScope?.();
    const isolation = panel.worktreeIsolation?.();
    if (!design && parentToolUseId !== null && THEME_TOOLS.has(damoclesName)) return { block: true, reason: formatPolicyBlockReason(NESTED_THEME_REFUSAL) };
    if (!design && !isolation && category !== 'write') return undefined;
    const input = normalizeToolInput(event.toolName, event.input as Record<string, unknown>);
    const facts = await callFacts();
    const call = await writeTarget();
    const target = call && 'local' in call ? call : undefined;
    const blocked = (call && 'unplaced' in call ? call.refusal : undefined)
      ?? (design ? designWriteBlock(damoclesName, input, design, { ...facts, mcpReadOnly }) : undefined)
      ?? (target ? designFilesWriteBlock(target) : undefined)
      ?? (target ? await artifactRefusal(target) : undefined)
      ?? (isolation && target ? worktreeWriteBlock(target, isolation) : undefined)
      ?? (isolation ? worktreeIsolationBlock(damoclesName, input, isolation) : undefined);
    return blocked === undefined ? undefined : { block: true, reason: formatPolicyBlockReason(blocked) };
  };

  const unreachable = userScopeRefusal(event.toolName);
  if (unreachable !== undefined) return { block: true, reason: formatPolicyBlockReason(englishText(unreachable)) };

  if (preToolUse) {
    const result = await preToolUse.run(event, callSignal);
    if (result?.systemMessages.length) preToolUse.notify(result.systemMessages);
    if (result && 'aborted' in result) return abortedWhileWaiting();
    const stopped = stoppedByUser();
    if (stopped) return stopped;
    if (result) {
      const asCalled = normalizeToolInput(event.toolName, event.input as Record<string, unknown>);
      if (result.mutated && result.decision !== 'deny') {
        // `finalInput` is the COMPLETE rewritten input: dispatch chains each hook's `updated_input` onto a
        // copy of the original tool input, so it always carries every key. Merging it back is therefore a
        // full overwrite of the live keys — there is no "hook dropped a key but it survives" case. The
        // approval diff is built from this same rewritten input below, so the user sees exactly what runs.
        Object.assign(event.input, denormalizeToolInput(event.toolName, result.finalInput));
      }
      if (result.decision === 'deny') {
        preToolUse.onDecision(damoclesName, 'deny', result.reason, result.terminate === true);
        // A hook deny defaults to non-terminating; `terminate` is the hook author's explicit opt-in.
        const reason = formatPolicyBlockReason(result.reason ?? 'Blocked by a configured PreToolUse hook');
        return result.terminate ? terminating(reason, 'hook') : { block: true, reason };
      }
      // Fail closed BEFORE the force-allow: a hook that timed out or failed to spawn may be the one that
      // would have denied, and a force-allow skips the gate entirely (canUseTool, plan mode, the
      // read-only-shell classifier, settings deny rules). A surviving sibling's `allow` is not evidence
      // that the down hook would have agreed.
      if (result.anyFailed && (category === 'write' || category === 'shell' || foreign === true || (isMcp && !mcpReadOnly))) {
        return gateErrorFallback();
      }
      // pi checked the model's arguments before this gate ran (`prepareToolCall` in pi-agent-core), so it never checks a rewrite.
      if (result.mutated) {
        const definition = panel.toolDefinition?.(event.toolName);
        if (definition === undefined) {
          return { block: true, reason: formatPolicyBlockReason(`A PreToolUse hook rewrote the input of ${damoclesName}, but ${damoclesName}'s parameters could not be found, so the rewrite could not be checked.`) };
        }
        const checked = await piCheckedArguments(definition, { ...(event.input as Record<string, unknown>) });
        if ('problems' in checked) {
          // The problems name what the hook wrote, which no mask has read.
          return { block: true, reason: formatPolicyBlockReason(`A PreToolUse hook rewrote ${damoclesName}'s input into one its parameters reject: ${maskedText(argumentProblemsText(checked.problems))}`) };
        }
        const live = event.input as Record<string, unknown>;
        for (const key of Object.keys(live)) delete live[key];
        Object.assign(live, checked.input);
        // The card shows the input that runs; the model's own stays on its assistant message.
        const ran = normalizeToolInput(event.toolName, live);
        if (!isDeepStrictEqual(ran, asCalled) && session !== undefined) panel.showGateDetails?.(event.toolCallId, recordHookInput(session.id, event.toolCallId, ran));
      }
      if (result.additionalContext) pendingContext = result.additionalContext;
      if (result.decision === 'allow') {
        const isolated = await isolationBlock();
        if (isolated) return isolated;
        // A hook's allow in a design chat still leaves an extension's tool or a non-read-only MCP call to `gateVerdict`, which asks the user (PD-4, PD-25),
        // and so it does a write to an authority file.
        const authorityWrite = await controlAsk();
        if (!onlyUserApproves && authorityWrite === undefined) {
          preToolUse.onDecision(damoclesName, 'allow', result.reason, false);
          return proceed();
        }
        log('[PermissionGate] a PreToolUse hook allowed %s, which only the user can approve %s', damoclesName, authorityWrite !== undefined ? 'for a control file' : 'in a design chat');
      }
    }
  }

  const isolated = await isolationBlock();
  if (isolated) return isolated;

  const input = normalizeToolInput(event.toolName, event.input as Record<string, unknown>);
  // Read after the hooks, since a hook's `updatedInput` can change which server a resource call names.
  const mcpTool = foreign === true ? undefined : isMcp ? panel.mcpToolIdentity?.(damoclesName) : mcpResourceIdentity(damoclesName, input);
  const decidedAs = foreign === true ? { name: damoclesName, input } : permissionCallOf(damoclesName, input, panel.permissionHandler.sessionCwd());
  if ('undecidable' in decidedAs) return { block: true, reason: formatPolicyBlockReason(decidedAs.undecidable) };

  // A GitHub or GitLab call: blocks no rule can lift come first, then its target, which project-scoped rules name.
  const forgeCall = isForgeTool(damoclesName) && foreign !== true;
  const forge = forgeCall ? panel.forgeTools : undefined;
  let forgeProject: string | undefined;
  if (forgeCall) {
    if (!forge) return { block: true, reason: formatPolicyBlockReason('The GitHub and GitLab tools are not available to this agent.') };
    const fixed = gateVerdict({ name: damoclesName, input, mcpReadOnly: false, rule: null }, panel);
    if (fixed.kind === 'block') return { block: true, reason: formatPolicyBlockReason(fixed.reason) };
    let target: Awaited<ReturnType<ForgeToolsPort['target']>>;
    try {
      target = await forge.target({ tool: damoclesName, input, toolCallId: event.toolCallId }, callSignal ?? NEVER_ABORT);
    } catch (err) {
      if (callSignal?.aborted) return abortedWhileWaiting();
      throw err;
    }
    if (callSignal?.aborted) return abortedWhileWaiting();
    if (!target.ok) return { block: true, reason: formatPolicyBlockReason(target.answer.text) };
    forgeProject = target.project;
  }

  // The full approval flow: the prompt for gating tools and unknown tools, and for any call an ask rule names.
  const askUser = async (call: GatedCall, requiresUser: boolean): Promise<ToolCallEventResult | undefined> => {
    const stopped = stoppedByUser();
    if (stopped) return stopped;
    // a forge write's card names server, project and account, resolved before the prompt shows; YOLO, allow and deny rules skip it
    let forgeCard: { readonly permissionDetail: PermissionDetail; readonly suggestions: PermissionUpdate[] } | undefined;
    if (forge && FORGE_WRITE_TOOLS.has(damoclesName)) {
      const decided = panel.permissionHandler.decide(call.name, call.input, call.rule, requiresUser, call.reachesNetwork === true);
      if (decided === 'deny') return { block: true, reason: formatPolicyBlockReason(SETTINGS_RULE_DENY) };
      if (decided !== 'allow') {
        let approval: ForgeApprovalAnswer;
        try {
          approval = await forge.approval({ tool: damoclesName, input, toolCallId: event.toolCallId }, callSignal ?? NEVER_ABORT);
        } catch (err) {
          if (callSignal?.aborted) return abortedWhileWaiting();
          throw err;
        }
        if (callSignal?.aborted) return abortedWhileWaiting();
        if (!approval.ok) return { block: true, reason: formatPolicyBlockReason(approval.answer.text) };
        forgeCard = { permissionDetail: approval.detail, suggestions: [approval.suggestion] };
      }
    }
    const facts = await callFacts();
    const networkCard = call.reachesNetwork ? networkPathDetail(damoclesName, facts) : undefined;
    const pathCard = facts.outsidePage ? outsideFolderDetail(damoclesName, facts.outsidePage, networkCard) : networkCard;
    const result = await panel.permissionHandler.canUseTool(
      damoclesName,
      input,
      {
        ...buildCanUseToolContext(event.toolCallId, callSignal, parentToolUseId, mcpTool),
        ...(forgeCard ?? {}),
        ...(pathCard ? { permissionDetail: pathCard } : {}),
        runsUnasked: () => runsUnasked(call, panel),
        blockedNow: () => blockedNow(call, panel),
        ...(call.controlFile !== undefined ? { controlFile: call.controlFile } : {}),
        ...(requiresUser ? { requiresUser: true as const, rule: call.rule } : { rule: call.rule }),
        ...(call.reachesNetwork ? { reachesNetwork: true as const } : {}),
        ...(call.outsideFolder ? { outsideFolder: true as const } : {}),
        ...(call.foreign ? { foreign: true as const } : {}),
      },
    );
    // A Stop withdraws the prompt, which settles as an unasked deny, so this check must come first.
    const stoppedDuringPrompt = stoppedByUser();
    if (stoppedDuringPrompt) return stoppedDuringPrompt;
    // `interrupt` becomes pi's `terminate`, and only `buildUserDenyResult`/`buildUserFileEditDenyResult`
    // (permission-handler/utils.ts) ever set it: the user answered the prompt and left the feedback box
    // empty. An unexplained "no" means stop; "no, do X instead" is instruction the model must keep. Every
    // deny the user was NOT asked about goes through `buildUnaskedDenyResult`, which cannot set it and
    // marks it `policy`, so the model is never told the user rejected it.
    // See docs/invariants.md ("Permissions and plan mode") for pi's per-batch terminate semantics.
    if (result.behavior !== 'deny') {
      // Sent whether or not a prompt was raised, since `canUseTool` does not say; a running card ignores it.
      panel.postMessage?.({ type: 'toolPending', toolUseId: event.toolCallId, toolName: damoclesName, input, parentToolUseId });
      return proceed();
    }
    if (result.policy) return { block: true, reason: formatPolicyBlockReason(result.message) };
    const reason = formatDenyReason(result.message);
    return result.interrupt ? terminating(reason, 'user') : { block: true, reason };
  };

  if (GATE_ALLOW_ALWAYS.has(damoclesName) && foreign !== true) return proceed();

  const { shellVerdict, reachesNetwork: networkPath, outsidePage, pageRefusal, grantedPage } = await callFacts();
  if (pageRefusal !== undefined) return { block: true, reason: formatPolicyBlockReason(pageRefusal) };
  // A write to an authority file and a call only the user approves ask under YOLO too, where a deny rule still denies them, so
  // their rules are read under YOLO.
  const controlFile = await controlAsk();
  const ruleOptions = {
    ...(networkPath ? { pathsAsWritten: true as const } : {}),
    ...(forgeProject !== undefined ? { forgeProject } : {}),
    ...(controlFile !== undefined || onlyUserApproves ? { ignoreBypass: true as const } : {}),
  };
  let rule = await panel.permissionHandler.matchRule(decidedAs.name, decidedAs.input, mcpTool, ruleOptions);
  // A call decided as another tool's keeps its own tool's rule too, and the stricter of the two decides (D101). A theme tool's
  // allow rule approves its card's change only, never the read, fetch or generation of its source.
  if (decidedAs.name !== damoclesName) {
    const own = await panel.permissionHandler.matchRule(damoclesName, input, mcpTool, ruleOptions);
    rule = stricterRule(rule, own === 'allow' && THEME_TOOLS.has(damoclesName) ? null : own);
  }
  // A page outside the project is a file the browser reads, so a Read deny or ask rule on it decides too; a Read allow grants no folder.
  const pageFile = outsidePage?.file ?? grantedPage;
  if (pageFile !== undefined) {
    const readRule = await panel.permissionHandler.matchRule(TOOL_READ, { file_path: pageFile }, undefined, ruleOptions);
    if (readRule === 'deny' || readRule === 'ask') rule = stricterRule(rule, readRule);
  }
  // A design tool reads the project files its input names, so a Read deny or ask rule on one decides too (D101); a Read allow grants none.
  if (isDesignToolName(damoclesName) && damoclesName !== TOOL_IMPORT_ASSET && foreign !== true) {
    for (const file of designToolProjectPaths(damoclesName, input, panel.permissionHandler.sessionCwd())) {
      if (rule === 'deny') break;
      const readRule = await panel.permissionHandler.matchRule(TOOL_READ, { file_path: file }, undefined, ruleOptions);
      if (readRule === 'deny' || readRule === 'ask') rule = stricterRule(rule, readRule);
    }
  }
  const call: GatedCall = {
    name: decidedAs.name, input: decidedAs.input, mcpReadOnly, rule, ...(shellVerdict ? { shellVerdict } : {}), ...(networkPath ? { reachesNetwork: true as const } : {}), ...(outsidePage ? { outsideFolder: true as const } : {}),
    ...(parentToolUseId !== null ? { nested: true as const } : {}), ...(decidedAs.name !== damoclesName ? { tool: damoclesName } : {}),
    ...(controlFile !== undefined ? { controlFile } : {}), ...(foreign === true ? { foreign: true as const } : {}),
  };
  const verdict = gateVerdict(call, panel);
  if (verdict.kind === 'block') return { block: true, reason: formatPolicyBlockReason(verdict.reason) };
  // a source that cannot be used now is refused before anything asks
  const source = THEME_TOOLS.has(damoclesName) ? themeCallSource(input) : undefined;
  const unusable = source !== undefined && 'kind' in source ? panel.themeSourceRefusal?.(source) : undefined;
  if (unusable !== undefined) return { block: true, reason: formatPolicyBlockReason(unusable) };
  return verdict.kind === 'run' ? proceed() : askUser(call, verdict.requiresUser === true);
}

/** Why a tool whose user-scope service this core cannot reach never runs, in any mode, before any hook; undefined while it can. */
export function userScopeRefusal(piToolName: string): LocalizedText | undefined {
  if (!userScopeToolNames(userScopeReach()).has(piToolName)) return undefined;
  const relayedServer = relayedServerOfTool(piToolName);
  return relayedServer !== undefined ? relayedMcpUnreachableReason(relayedServer)
    : isForgeTool(piToolName) ? forgeUnreachableReason()
    : THEME_TOOLS.has(piToolName) ? themeUnreachableReason() : browserClosedReason();
}

/** A page's tool call as the gate reads the agent's: its pi name and input, an MCP tool's identity, a forge call's resolved target. */
export interface PageToolCall {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly mcpTool?: McpToolIdentity;
  readonly forgeProject?: string;
}

/**
 * A page's tool call as the gate judges the agent's (docs/artifacts.md "Live data"): first the control files, a read-only MCP
 * tool's string inputs read as the files it opens; then the settings rules: a deny rule refuses it, an ask rule asks on every
 * call, and otherwise the artifact's grant decides, since an allow rule, YOLO and a hook never answer a page's access prompt.
 * Rules are matched as the gate matches the agent's call, under YOLO too, as for a call only the user approves.
 */
export async function pageToolVerdict(handler: Pick<PermissionHandler, 'matchRule' | 'sessionCwd'>, call: PageToolCall): Promise<{ readonly kind: 'refused'; readonly reason: LocalizedText } | { readonly kind: 'ask' } | { readonly kind: 'grant' }> {
  // a GitHub or GitLab read opens no file of this computer
  if (call.mcpTool !== undefined) {
    const controlled = await controlFileVerdict(call.name, call.input, handler.sessionCwd(), { mcpReadOnly: true });
    // a read-only call only blocks; any verdict but a credential's block is a check that could not decide
    if (controlled !== undefined) return { kind: 'refused', reason: 'block' in controlled && controlled.block !== undefined ? controlled.block.reason : l(PAGE_CONTROL_UNCHECKED) };
  }
  let rule: PermissionBehavior | null;
  try {
    rule = await handler.matchRule(call.name, call.input, call.mcpTool, { ignoreBypass: true, ...(call.forgeProject !== undefined ? { forgeProject: call.forgeProject } : {}) });
  } catch (err) {
    if (err instanceof PermissionRulesUnreadable) return { kind: 'refused', reason: err.text };
    throw err;
  }
  if (rule === 'deny') return { kind: 'refused', reason: l(SETTINGS_RULE_DENY) };
  return rule === 'ask' ? { kind: 'ask' } : { kind: 'grant' };
}

/**
 * Why a running tool may not copy project file `written`, a path it found in a file rather than in its input, judged as the gate
 * judges an ImportAsset of that `path` (D101): the control files, then the ImportAsset and Read rules. An ask rule refuses too,
 * since only a call can ask, and says to copy it with ImportAsset. Undefined when the copy may run.
 */
export async function projectAssetRefusal(handler: Pick<PermissionHandler, 'matchRule' | 'sessionCwd'>, written: string): Promise<LocalizedText | undefined> {
  const cwd = handler.sessionCwd();
  const opened = importAssetProjectPath(written, cwd);
  if (opened === undefined) return l('{0} is not a project path every reader opens as the same file, so it was not copied.', written);
  const controlled = await controlFileVerdict(TOOL_IMPORT_ASSET, { path: written }, cwd, { mcpReadOnly: false });
  if (controlled !== undefined) return 'block' in controlled && controlled.block !== undefined ? controlled.block.reason : l(PROJECT_ASSET_UNCHECKED);
  let rule: PermissionBehavior | null;
  try {
    rule = stricterRule(await handler.matchRule(TOOL_READ, { file_path: opened }), await handler.matchRule(TOOL_IMPORT_ASSET, { path: written }));
  } catch (err) {
    if (err instanceof PermissionRulesUnreadable) return err.text;
    throw err;
  }
  if (rule === 'deny') return l(SETTINGS_RULE_DENY);
  return rule === 'ask' ? l('A rule in your Damocles settings asks before this file is read, so it was not copied; copy it with ImportAsset to be asked.') : undefined;
}

/** The server an MCP resource tool call names, so `mcp__<server>` rules cover it as one of that server's tools. */
function mcpResourceIdentity(toolName: string, input: Record<string, unknown>): McpToolIdentity | undefined {
  const server = input['server'];
  return isMcpResourceToolName(toolName) && typeof server === 'string' && server !== '' ? { server, tool: toolName } : undefined;
}

const RULE_STRENGTH: Readonly<Record<PermissionBehavior, number>> = { allow: 1, ask: 2, deny: 3 };

/** The stricter of two matched settings rules, deny over ask over allow, as rules across settings files combine. */
function stricterRule(a: PermissionBehavior | null, b: PermissionBehavior | null): PermissionBehavior | null {
  if (a === null || b === null) return a ?? b;
  return RULE_STRENGTH[a] >= RULE_STRENGTH[b] ? a : b;
}

const IMPORT_ASSET_SOURCES = ['path', 'file', 'url'] as const;

/**
 * The call whose settings rules and defaults decide `name`'s permission (D101): an ImportAsset from `url` as the chat's WebFetch
 * of that URL, one from `file` as a Read of that path, and one from a project `path` as a Read of the file every reader opens for
 * it below `cwd` (`importAssetProjectPath`), a ThemeSet as its source's call (`themeSourceCall`), any other call as itself; the
 * gate adds the tool's own rule to a mapped call's. An ImportAsset that names no single source, or a `path` the readers would
 * open as different files, cannot be decided.
 */
function permissionCallOf(name: string, input: Record<string, unknown>, cwd: string): { name: string; input: Record<string, unknown> } | { undecidable: string } {
  if (name === TOOL_THEME_SET) return themeSourceCall(input);
  if (name !== TOOL_IMPORT_ASSET) return { name, input };
  const named = IMPORT_ASSET_SOURCES.filter((source) => input[source] !== undefined);
  const source = named.length === 1 ? named[0]! : undefined;
  const value = source === undefined ? undefined : input[source];
  if (source === undefined || typeof value !== 'string' || value === '') {
    return { undecidable: 'ImportAsset takes exactly one of path, file and url, as a non-empty string, so this call could not be approved.' };
  }
  if (source === 'url') return { name: TOOL_WEB_FETCH, input: { url: value } };
  if (source === 'file') return { name: TOOL_READ, input: { file_path: value } };
  const project = importAssetProjectPath(value, cwd);
  return project === undefined ? { undecidable: IMPORT_ASSET_PATH_REFUSAL } : { name: TOOL_READ, input: { file_path: project } };
}

/**
 * The call a ThemeSet is decided as: with a `file` source a Read of that path, with a `url` source or `install` a WebFetch of
 * that URL, with a `generate` the image generation of its prompt; with no source (sprites included, which read nothing) or an attachment, itself.
 */
function themeSourceCall(input: Record<string, unknown>): { name: string; input: Record<string, unknown> } | { undecidable: string } {
  const source = themeCallSource(input);
  if (source === undefined) return { name: TOOL_THEME_SET, input };
  if ('refused' in source) return { undecidable: `${source.refused} This call could not be approved.` };
  switch (source.kind) {
    case 'file': return { name: TOOL_READ, input: { file_path: source.file } };
    case 'url': return { name: TOOL_WEB_FETCH, input: { url: source.url } };
    case 'generate': return { name: TOOL_GENERATE_IMAGE, input: { ...themeImageInput(source) } };
    default: return { name: TOOL_THEME_SET, input };
  }
}

/** A call the gate decides, as it reached the gate once its PreToolUse hooks ran. */
export interface GatedCall {
  /** The Damocles tool name, or for an ImportAsset or a ThemeSet source the call it is decided as (`permissionCallOf`). */
  name: string;
  /** The normalized input the approval flow sees. */
  input: Record<string, unknown>;
  /** Whether it is a read-only-annotated MCP tool. */
  mcpReadOnly: boolean;
  /** The settings rule it matched when it reached the gate, null when none did, or YOLO was on and the call is not one only the user approves. */
  rule: PermissionBehavior | null;
  /** A shell call's `provenReadOnlyShell` verdict, taken once when it reached the gate; a shell call without one is not proven. */
  shellVerdict?: ReadOnlyVerdict;
  /** Its file path may reach a network host the chat does not live on (`CallFacts.reachesNetwork`). */
  reachesNetwork?: true;
  /** It loads a file page outside the chat's folders, whose run grants the page's folder (`CallFacts.outsidePage`). */
  outsideFolder?: true;
  /** A subagent or team member made it. */
  nested?: true;
  /** The Damocles tool a call decided as another tool's is (`permissionCallOf`); absent when `name` is it. */
  tool?: string;
  /** It writes to an authority file (`controlFileVerdict`): only the user's yes runs it, in every mode. */
  controlFile?: ControlFilePrompt;
  /** A pi extension's tool under a name of Damocles' (`PanelGateContext.ownTool`), which is decided as an unknown tool. */
  foreign?: true;
}

/**
 * Whether a call asks when no settings rule decides it, in every mode: its path may reach a network host, it grants a folder, or
 * it is a pi extension's tool under a name of Damocles' tools.
 */
function asksUnlessRuled(call: GatedCall): boolean {
  return call.reachesNetwork === true || call.outsideFolder === true || call.foreign === true;
}

/**
 * Run the call, block it with a policy reason, or hand it to the approval flow (`canUseTool`). `requiresUser`: only the user's
 * answer approves it, which YOLO does not give (a design chat's extension tool or MCP call that is not read-only, PD-25).
 */
export type GateVerdict = { kind: 'run' } | { kind: 'block'; reason: string } | { kind: 'approval'; requiresUser?: true };

const RUN: GateVerdict = { kind: 'run' };
const APPROVAL: GateVerdict = { kind: 'approval' };
const USER_APPROVAL: GateVerdict = { kind: 'approval', requiresUser: true };
const SETTINGS_RULE_DENY = 'Permission denied by a rule in your Damocles settings.';
const PAGE_CONTROL_UNCHECKED = 'Damocles could not check this call for sign-in and settings files, so the page cannot use it.';
const PROJECT_ASSET_UNCHECKED = 'Damocles could not check this file for sign-in and settings files, so it was not copied.';

/**
 * The gate's decision on a call under the current permission state. Synchronous, so an open prompt is
 * decided again by this same function when the mode or YOLO changes (`runsUnasked`).
 */
export function gateVerdict(call: GatedCall, panel: GatePermissionContext): GateVerdict {
  const { name, input, rule } = call;
  // A path that may reach a network host, or a page outside the chat's folders, asks unless an allow rule names the call.
  const byRule = (): GateVerdict => (rule === 'deny' ? { kind: 'block', reason: SETTINGS_RULE_DENY }
    : rule === 'ask' || (asksUnlessRuled(call) && rule !== 'allow') ? APPROVAL : RUN);

  // an unknown tool's path, whichever of Damocles' names it borrows; in a design chat only the user approves it (PD-25)
  if (call.foreign === true) return call.controlFile === undefined && !panel.designScope?.() ? APPROVAL : rule === 'deny' ? { kind: 'block', reason: SETTINGS_RULE_DENY } : USER_APPROVAL;

  // In-process MCP module tools (memory/compass/browser, now PascalCase): auto-allow with exact SDK
  // parity — the SDK's `mcp__` rule never prompted, but a settings deny rule is still honored (FR-4)
  // and an ask rule prompts. Web tools are NOT here — they are in `READ_ONLY_TOOLS`, so they fall
  // through to the read branch.
  if (GATEABLE_MODULE_NAMES.has(name)) return byRule();

  // Design tools run by settings rule; they are not module tools, which never wait for the checkpoint baseline (PD-42).
  if (DESIGN_PI_TOOL_NAMES.has(name)) return byRule();

  // The artifact tools only load and show a page the chat may open, so settings rules alone decide them, in every mode.
  if (ARTIFACT_TOOLS.has(name)) return byRule();

  // checked again here, so a mode change settles an open prompt as this block (`blockedNow`)
  const importBlocked = importAssetModeBlock(call.tool ?? name, panel);
  if (importBlocked !== undefined) return { kind: 'block', reason: importBlocked };

  // The theme tools raise their own cards in every mode, plan mode and YOLO included, so they get no generic card unless an ask
  // rule names them; only the main chat of a chat that is not a design chat runs them. A source is decided as the Read or
  // WebFetch it is, in every mode, and a generation as GenerateImage is outside plan mode, which asks for it rather than block.
  const themeTool = call.tool ?? name;
  if (THEME_TOOLS.has(themeTool)) {
    if (rule === 'deny') return { kind: 'block', reason: SETTINGS_RULE_DENY };
    if (panel.designScope?.()) return { kind: 'block', reason: DESIGN_CHAT_THEME_REFUSAL };
    if (call.nested) return { kind: 'block', reason: NESTED_THEME_REFUSAL };
    if (name === themeTool) return rule === 'ask' ? APPROVAL : RUN;
    return panel.permissionHandler.decide(name, input, rule, false, asksUnlessRuled(call)) === 'allow' ? RUN : APPROVAL;
  }

  // A write to an authority file: plan mode and a read-only agent still block it, a deny rule denies it, and otherwise only the
  // user's yes runs it, whatever YOLO, an allow rule or the mode says (docs/permissions.md "Control files").
  if (call.controlFile !== undefined) {
    const blocked = writeModeBlock(call, panel);
    if (blocked !== undefined) return blocked;
    return rule === 'deny' ? { kind: 'block', reason: SETTINGS_RULE_DENY } : USER_APPROVAL;
  }

  // A design chat (PD-4, PD-25); `designWriteBlock` already refused writes outside its folder and unproven shell commands.
  if (panel.designScope?.()) {
    if (isForgeTool(name)) return { kind: 'block', reason: DESIGN_CHAT_FORGE_REFUSAL };
    if (SHELL_TOOLS.has(name)) {
      const verdict = call.shellVerdict ?? UNPROVEN;
      return verdict.readOnly ? byRule() : { kind: 'block', reason: designShellRefusal(verdict) };
    }
    if (name === TOOL_EDIT || name === TOOL_WRITE) return byRule();
    if (name === TOOL_GENERATE_IMAGE) return APPROVAL;
    if (name.startsWith('mcp__') && !call.mcpReadOnly) return rule === 'deny' ? { kind: 'block', reason: SETTINGS_RULE_DENY } : USER_APPROVAL;
  }

  // Plan mode blocks the write-category tools. A shell command `provenReadOnlyShell` proves read-only
  // auto-runs; any other goes through canUseTool like default mode (prompt, settings rules, YOLO), so
  // the model can gather what the plan needs (services, logs, endpoints) with the user's approval. The
  // plan-mode prompt forbids changing files through the shell. The ONE write carve-out is Edit/Write to
  // the plan file (US-002): it falls through to the normal flow where the EvaluatorManager auto-allows
  // the plans-dir write. MCP tools are NOT blocked here: they follow normal-mode rules, since the user
  // controls which servers are enabled.
  // Read-only SUBAGENTS (Explore/Plan, team reviewers, any agent whose toolset omits every write tool)
  // get the same shell rule in every permission mode: proven reads auto-run, anything else asks, and
  // YOLO approves it. Their prompts forbid writing through the shell. They have no plan file.
  //
  // MCP is exempt from the read-only-SUBAGENT branch too, on purpose and by the same reasoning. This
  // is load-bearing now that nested agents receive MCP tools: `toolCategory('mcp__…')` is `'other'`
  // (tool-normalization.ts:47-51), so the `write`/`shell` condition below never catches an MCP call,
  // and a read-only agent reaches MCP under normal-mode rules — annotated reads auto-allow, everything
  // else routes to `canUseTool` and prompts. That is a DECISION, not an oversight, and it is wrong to
  // "fix" in either direction without reading this:
  //   - Blocking MCP for read-only subagents would make them stricter than the panel AND stricter than
  //     plan mode, which the paragraph above already exempts. Most servers omit `readOnlyHint`
  //     entirely, so it would fail closed against the common case and grant Explore/Plan nothing.
  //   - Auto-allowing non-annotated MCP for them would be laxer than the panel. It is not.
  // `docs/invariants.md` scopes the read-only-agent rule to the SHELL: an unproven command needs the
  // user's approval, so `echo > file` cannot silently undo a denied `Edit`; it is not a general
  // capability ceiling. The trust boundary for MCP is the user's server-enablement list, which a
  // subagent cannot widen.
  const category = toolCategory(name);
  const planMode = panel.isPlanMode();
  const readOnlyAgent = panel.readOnlyShell === true;
  if (category === 'shell' && (planMode || readOnlyAgent)) {
    // A shell tool `provenReadOnlyShell` cannot read always asks; never default it to allow.
    if (call.shellVerdict?.readOnly !== true) return APPROVAL;
    // Auto-allow unless a settings rule names the command: never hand it to canUseTool for the
    // read-only verdict alone, since with no rule it would prompt for every shell command.
    return byRule();
  }
  const writeBlocked = writeModeBlock(call, panel);
  if (writeBlocked !== undefined) return writeBlocked;

  // Read tools (incl. known extension read tools + read-only MCP tools) auto-allow, still honoring
  // settings deny rules. The evaluator answers ask for them only when an ask rule names the call, and
  // that prompts in every mode.
  // A read whose path may reach a network host the chat does not live on asks, unless a rule decides it (`decide`'s `reachesNetwork`),
  // since opening it sends the user's Windows credentials to that host.
  if (category === 'read' || call.mcpReadOnly) {
    const evaluation = panel.permissionHandler.decide(name, input, rule, false, asksUnlessRuled(call));
    if (evaluation === 'deny') return { kind: 'block', reason: SETTINGS_RULE_DENY };
    if (evaluation !== 'ask') return RUN;
  }

  // Gating tools (Edit/Write/Bash/PowerShell) + unknown tools: full approval flow.
  return APPROVAL;
}

/** Plan mode's and a read-only agent's block of a write-category tool; the plan file is plan mode's one carve-out. */
function writeModeBlock(call: GatedCall, panel: GatePermissionContext): GateVerdict | undefined {
  const { name, input } = call;
  const planMode = panel.isPlanMode();
  if (toolCategory(name) !== 'write' || !(planMode || panel.readOnlyShell === true)) return undefined;
  // The plan file is on this computer's drives, so a path reaching a network host is never it, and is not touched.
  const isPlanFileEdit =
    planMode &&
    call.reachesNetwork !== true &&
    (name === TOOL_EDIT || name === TOOL_WRITE) &&
    panel.permissionHandler.isPlanFile(typeof input['file_path'] === 'string' ? (input['file_path'] as string) : '');
  if (isPlanFileEdit) return undefined;
  return { kind: 'block', reason: planMode ? PLAN_MODE_WRITE_BLOCK : READ_ONLY_AGENT_WRITE_BLOCK };
}

const PLAN_MODE_WRITE_BLOCK = 'Plan mode is active — only read-only tools are allowed until you exit the plan.';
const READ_ONLY_AGENT_WRITE_BLOCK = 'You are a read-only agent — only read-only tools are allowed.';

/** Why plan mode or a read-only agent never runs ImportAsset outside a design chat, where it writes an artifact's file. */
function importAssetModeBlock(tool: string, panel: GatePermissionContext): string | undefined {
  if (tool !== TOOL_IMPORT_ASSET || panel.designScope?.()) return undefined;
  if (panel.isPlanMode()) return PLAN_MODE_WRITE_BLOCK;
  return panel.readOnlyShell === true ? READ_ONLY_AGENT_WRITE_BLOCK : undefined;
}

/** Why the gate would block `call` under the current permission state, for an open prompt a mode change settles. */
export function blockedNow(call: GatedCall, panel: GatePermissionContext): string | undefined {
  const verdict = gateVerdict(call, panel);
  return verdict.kind === 'block' ? verdict.reason : undefined;
}

const UNPROVEN: ReadOnlyVerdict = { readOnly: false, reason: 'no read-only verdict was taken for this command' };

/**
 * Whether the gate would run `call` with no prompt under the current permission state: its own verdict,
 * and for a call it hands to the approval flow, the evaluator's, which `canUseTool` applies the same way.
 */
export function runsUnasked(call: GatedCall, panel: GatePermissionContext): boolean {
  const verdict = gateVerdict(call, panel);
  return verdict.kind === 'run'
    || (verdict.kind === 'approval' && panel.permissionHandler.decide(call.name, call.input, call.rule, verdict.requiresUser === true, asksUnlessRuled(call)) === 'allow');
}
