import type {
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  BuildSystemPromptOptions,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {
  buildEnvironmentSection,
  buildModelSection,
  ENVIRONMENT_SECTION,
  EXPLORE_FALLBACK_SECTION,
  MODEL_SECTION,
  SYSTEM_PROMPT_PREAMBLE,
  THINKING_OFF_SECTION,
  TONE_REMINDER_SECTION,
  WEB_VERIFICATION_SECTION,
} from './system-prompt';
import { COMPASS_SYSTEM_PROMPT } from '../compass/system-prompt';
import { MEMORY_SYSTEM_PROMPT } from '../memory/system-prompt';
import { log } from '../logger';
import { getPiCodingAgent } from './pi-loader';
import { findSessionPlanFiles } from '../paths';
import { buildPlanModeGuidance, PLAN_MODE_SECTION } from './plan-mode-guidance';
import { DESIGN_LINK_SECTION, designLinkSection, designSection, type DesignLinkFolders } from '../design/guidance';
import type { DesignRuleSet } from '../design/rule-set';
import type { ArtifactPromptInputs } from '../artifacts/session-artifacts';
import { ARTIFACTS_SECTION } from '../artifacts/artifact-guidance';
import { mainPlanModeStatement, planModeNoticeAtPromptStart } from './plan-mode-change';
import { mechanismLabels, SESSION_TEAM_RULE } from './delivery-mechanisms';
import { isWebSearchEnabled } from './web-access';
import { CONTEXT_INJECTION_CUSTOM_TYPE, readLiveInjections } from './live-injections';
import { isCancelNoteDispatch, nextPromptIndex } from './session-store/prompt-index';
import { earlierModelRuns } from './session-store/model-runs';
import { estimateTokens } from '../memory/token-estimate';
import { escapeAttribute } from '../memory/injection/render';
import { splitIdeContext } from '@shared/ide-context';
import { withoutTerminalAttachments } from '../terminal-attachment';
import type { ContextInjectionDetailsV1, LiveInjections } from '../memory/injection/details';
import type { InjectionBuildResult } from '../memory/managers/injection-manager';
import type { PanelGateContext, SystemPromptEnv } from './permission-gate';

/** The session-manager reads injection needs: the projection pi will send to the model, and the branch
 *  the prompt extends. */
export type ProjectionReader = Pick<ExtensionContext['sessionManager'], 'buildSessionProjection' | 'getBranch'>;

/**
 * Outside plan mode, name the session's existing plan file every turn so the model never has to hunt for
 * it when the user refers to "the plan" (read/update/follow). Resolved by the session's stable plan-id
 * suffix (`findSessionPlanFiles`) — the SAME lookup view/delete use — so it survives the first-message
 * slug evolving and names the real on-disk file rather than a recomputed path that may have drifted. Only
 * emitted when a file exists (a session that never planned gets nothing); the path is stable per session,
 * so the system-prompt prefix stays cache-stable across turns.
 */
function planFileReminder(planFilePath: string): string {
  return (
    `This session has a plan file at ${planFilePath}. When the user refers to "the plan" — to read, ` +
    `update, or follow it — use that exact file; do not search for it.`
  );
}

/**
 * Execution-time plan directive (gated on `!planMode && existingPlanFile`). A plan assigns each slice a
 * delivery mechanism; the solo/surgical default would otherwise let the agent rationalize doing a
 * delegated slice itself ("not parallelizable → skip it"). `teamEnabled` selects only whether the team
 * rung appears: with the feature off, `create_team` is not in the agent's toolset. The wording self-gates
 * per slice, so it is harmless for a plan that assigns direct work throughout.
 */
function planExecutionDirective(teamEnabled: boolean): string {
  // The labels are the ones `MECHANISM_RECORD_RULE` tells the planner to write, so the directive reads
  // back exactly what the plan records.
  const actions = [
    'implement a slice marked direct yourself',
    'spawn one specialist subagent (the Agent tool) for a slice marked specialist',
  ];
  if (teamEnabled) {
    actions.push(
      'start a team with create_team for a slice marked team, passing that slice\'s spec and ' +
        'acceptance criteria as the create_team `brief` argument (per that tool\'s description)',
    );
  }
  const actionList = `${actions.slice(0, -1).join(', ')}${actions.length > 2 ? ',' : ''} and ${actions.at(-1)}`;
  const delegationValue = teamEnabled
    ? 'a specialist and a team both add value for independent review on sequential, high-stakes work'
    : 'a specialist adds value for independent review on sequential, high-stakes work too';
  return (
    'When following this plan, treat the delivery mechanism it assigns each slice as the default. ' +
    `Each slice is marked ${mechanismLabels(teamEnabled)}: ${actionList}. Do not substitute solo work for a ` +
    'delegated slice on the grounds that the work "isn\'t parallelizable", because ' +
    `${delegationValue}. You may pick a different mechanism for a slice when the work turns out ` +
    'different from what the plan assumed. Say which slice, which mechanism, and why, in your next ' +
    'message, when you do.'
  );
}

/**
 * Render pi's discovered project-context files into the body of the `project_context` section, so
 * dropping pi's boilerplate doesn't drop CLAUDE.md/AGENTS.md (US-007). Must stay byte-identical to pi's
 * own `renderProjectContext`, and must not carry a `<project_context>` wrapper: pi wraps every section.
 */
function renderContextFiles(contextFiles: BuildSystemPromptOptions['contextFiles']): string {
  if (!contextFiles || contextFiles.length === 0) return '';
  return [
    'Project-specific instructions and guidelines:',
    ...contextFiles.map(({ path: filePath, content }) => `<project_instructions path="${filePath}">\n${content}\n</project_instructions>`),
  ].join('\n\n');
}

/** The tool pi's skills prose tells the model to load a skill file with. */
export type SkillFileReadTool = 'read' | 'bash';

/** Resolve the skills prose's tool with pi's own precedence: `read` when it is selected, else `bash`,
 *  else undefined, which is also pi's gate for emitting the section at all. The formatter writes
 *  "Use the read tool" or "Use bash" from this, so a bash-only session must resolve `bash` or the
 *  prose names a tool the session does not have. */
export function resolveSkillFileReadTool(selectedTools: readonly string[]): SkillFileReadTool | undefined {
  return (['read', 'bash'] as const).find((tool) => selectedTools.includes(tool));
}

/** Render pi's discovered skills via pi's own formatter, trimmed as pi trims it, so the Damocles
 *  `skills` section is byte-identical to the one it overwrites (US-007). */
function renderSkills(skills: BuildSystemPromptOptions['skills'], fileReadTool: SkillFileReadTool | undefined): string {
  const list = skills ?? [];
  if (list.length === 0 || !fileReadTool) return '';
  const format = getPiCodingAgent()?.formatSkillsForPrompt;
  return format ? format(list, fileReadTool).trim() : '';
}

/** The inputs the Damocles system prompt is a pure function of — all available outside a running turn,
 *  so the turn path and the `/context` preview can share one assembly function (no drift). */
export interface DamoclesSystemPromptInputs {
  env: SystemPromptEnv;
  memoryEnabled: boolean;
  planMode: boolean;
  /** Whether the multi-agent Team feature is enabled. It selects whether the team rung appears in the
   *  delivery-mechanism ladder: the `damocles_team` section, the plan-mode implementation directive and
   *  the execution-time directive a bound plan file carries; the other two rungs are emitted either way. */
  teamEnabled: boolean;
  /** Whether the native web tools are enabled (`damocles.pi.webSearch.enabled`, on by default). While
   *  off they are not in the session's eligible set at all, so both the `damocles_web_verification`
   *  section and the plan-mode research clause are suppressed rather than pointing the model at
   *  a `ToolSearch` group that answers "Not available in this session". Required, not optional: an
   *  omitted flag would silently render the `/context` preview web-off while the live turn renders it
   *  web-on, and this interface exists precisely to keep those two paths from drifting. */
  webSearchEnabled: boolean;
  /** The write-target path named in plan-mode guidance (used only when `planMode`). */
  planFilePath: string;
  /** The existing on-disk plan file to name in the non-plan-mode reminder, or undefined when none. */
  existingPlanFile: string | undefined;
  contextFiles: BuildSystemPromptOptions['contextFiles'];
  skills: BuildSystemPromptOptions['skills'];
  /** The tool the skills prose names, or undefined when the session has neither `read` nor `bash` and
   *  pi emits no skills section. Produce it with `resolveSkillFileReadTool`, never by hand. */
  skillFileReadTool: SkillFileReadTool | undefined;
  /** The models that wrote the chat's replies before its latest switch. Produce it with `earlierModelRuns` from the chat's branch, `env.model` and `env.userModels`, never by hand. */
  earlierModels: readonly string[];
  /** A design chat's folder and rule set: its `damocles_design` section replaces the plan sections. */
  design?: { folder: string; ruleSet: DesignRuleSet };
  /** A main chat's own design and imported designs: its `damocles_design_link` section. */
  designLinks?: DesignLinkFolders;
  /** The chat's artifacts sections (`SessionArtifacts.promptInputs`): absent for a design chat, VS Code and the setting off. */
  artifacts?: ArtifactPromptInputs;
}

/** The design inputs of a chat's system prompt, read from its branch per turn. */
export interface DesignPromptInputs {
  design?: { folder: string; ruleSet: DesignRuleSet };
  designLinks?: DesignLinkFolders;
}

/** The Damocles-owned pieces of the system prompt. `preamble` becomes pi's `customPrompt`, which pi
 *  emits untagged and which suppresses its identity, tool-prose, rules and docs blocks. */
export interface DamoclesPromptSections {
  /** Always `SYSTEM_PROMPT_PREAMBLE`, the same text for every input. */
  preamble: string;
  /** Insertion-ordered. A key whose content would be empty is absent, never present with an empty value. */
  sections: Record<string, string>;
}

/**
 * Assemble the Damocles system prompt (US-007), the single source of truth for both the turn path and
 * the `/context` preview/estimate: the constant preamble, then one named section per runtime input, so
 * changing one input repatches only its own section. pi re-sends every changed section in full as a
 * mid-conversation system message, so no input may reach the preamble.
 * `project_context`, `skills` and `model` reuse pi's own section names, which makes the Damocles entry overwrite
 * pi's natively built one in pi's slot instead of the prompt carrying that content twice.
 */
export function assembleDamoclesSystemPrompt(i: DamoclesSystemPromptInputs): DamoclesPromptSections {
  const sections: Record<string, string> = {};
  // pi renders this key as `<compass>`, which `buildAgentPrompt` looks for in an inherited parent prompt.
  if (i.env.compassEnabled) sections['compass'] = COMPASS_SYSTEM_PROMPT;
  else sections['damocles_explore'] = EXPLORE_FALLBACK_SECTION;
  if (i.webSearchEnabled) sections['damocles_web_verification'] = WEB_VERIFICATION_SECTION;
  if (i.teamEnabled) sections['damocles_team'] = SESSION_TEAM_RULE;
  if (i.memoryEnabled) sections['damocles_memory'] = MEMORY_SYSTEM_PROMPT;
  if (i.design) {
    // A design chat never plans (its mode is fixed at default), so the plan sections give way to its own.
    sections['damocles_design'] = designSection(i.design.folder, i.design.ruleSet);
  } else if (i.planMode) {
    // Plan mode names the write-target path (the model may not have written the file yet).
    sections[PLAN_MODE_SECTION] = buildPlanModeGuidance(i.planFilePath, { teamEnabled: i.teamEnabled, webSearchEnabled: i.webSearchEnabled });
  } else if (i.existingPlanFile) {
    sections['damocles_plan_file'] = planFileReminder(i.existingPlanFile);
    sections['damocles_plan_execution'] = planExecutionDirective(i.teamEnabled);
  }
  if (!i.design && i.designLinks) sections[DESIGN_LINK_SECTION] = designLinkSection(i.designLinks);
  // Two sections, so a new artifact re-sends only the list.
  if (!i.design && i.artifacts) {
    sections[ARTIFACTS_SECTION] = i.artifacts.guidance;
    if (i.artifacts.list !== undefined) sections['damocles_artifacts_list'] = i.artifacts.list;
  }
  const projectContext = renderContextFiles(i.contextFiles);
  if (projectContext) sections['project_context'] = projectContext;
  const skills = renderSkills(i.skills, i.skillFileReadTool);
  if (skills) sections['skills'] = skills;
  // Kept at the end so the model reads cwd and platform closest to its first tool call.
  sections[ENVIRONMENT_SECTION] = buildEnvironmentSection(i.env);
  // pi renders this one in its own slot, before `cwd`, whatever its position here.
  sections[MODEL_SECTION] = buildModelSection(i.env.model, i.earlierModels, i.env.userModels);
  if (i.env.thinkingDisabled) sections['damocles_output_form'] = THINKING_OFF_SECTION;
  // Inserted last so it stays the final section of the assembled prompt.
  sections['damocles_tone'] = TONE_REMINDER_SECTION;
  return { preamble: SYSTEM_PROMPT_PREAMBLE, sections };
}

/** Flatten the section map the way pi renders the same pieces (preamble untagged, every other section
 *  wrapped in a tag of its own name, joined by a blank line). Two pieces of the live prompt are pi's
 *  own and absent here: the `cwd` section pi always emits, and the `addendum` section it emits for a
 *  loader append-prompt, so the `/context` estimate under-counts by both. Order differs too: pi holds
 *  `project_context`, `skills` and `model` in their native slots ahead of `cwd` and appends the other keys
 *  after it, while this renders the map in insertion order. */
export function renderSections(p: DamoclesPromptSections): string {
  const parts = [p.preamble, ...Object.entries(p.sections).map(([name, content]) => `<${name}>\n${content}\n</${name}>`)];
  return parts.filter((part) => part.length > 0).join('\n\n');
}

/** The artifacts sections' inputs, or none when the chat writes no artifacts or they cannot be read now. */
async function artifactsInputs(panel: PanelGateContext, sessionManager: Pick<ProjectionReader, 'getBranch'>): Promise<{ artifacts?: ArtifactPromptInputs }> {
  if (!panel.artifactsPrompt) return {};
  try {
    const artifacts = await panel.artifactsPrompt(sessionManager.getBranch());
    return artifacts ? { artifacts } : {};
  } catch (err) {
    log('[PiAgentStart] the artifacts sections could not be built: %O', err);
    return {};
  }
}

/** Assemble the Damocles system prompt for this turn from the `before_agent_start` event + panel. */
async function buildDamoclesSystemPrompt(
  event: BeforeAgentStartEvent,
  panel: PanelGateContext,
  sessionId: string,
  sessionManager: Pick<ProjectionReader, 'getBranch'>,
): Promise<DamoclesPromptSections> {
  const planMode = panel.isPlanMode();
  const env = panel.getSystemPromptEnv();
  return assembleDamoclesSystemPrompt({
    env,
    memoryEnabled: !!panel.memoryService?.isEnabled,
    planMode,
    teamEnabled: panel.isTeamEnabled?.() ?? false,
    webSearchEnabled: isWebSearchEnabled(),
    planFilePath: panel.getPlanFilePath(),
    existingPlanFile: planMode ? undefined : (await findSessionPlanFiles(sessionId))[0],
    contextFiles: event.systemPromptOptions.contextFiles,
    skills: event.systemPromptOptions.skills,
    skillFileReadTool: resolveSkillFileReadTool(event.systemPromptOptions.selectedTools),
    earlierModels: earlierModelRuns(sessionManager.getBranch(), env.model, env.userModels),
    ...(panel.designPrompt?.() ?? {}),
    ...await artifactsInputs(panel, sessionManager),
  });
}

/**
 * This prompt's memory injection, a delta against `live`. Emits `contextInjectionStarted`,
 * which seeds the store's `executionPromptIndex`; without it the store drops the later
 * `memoryInjectionUpdate`. Null when memory is disabled or the build failed.
 */
async function buildMemoryContext(
  panel: PanelGateContext,
  sessionId: string,
  prompt: string,
  live: LiveInjections,
  promptIndex: number,
  abortSignal: AbortSignal | undefined,
): Promise<InjectionBuildResult | null> {
  const memory = panel.memoryService;
  if (!memory?.isEnabled) return null;
  panel.postMessage({ type: 'contextInjectionStarted', promptIndex });
  // The IDE block is Damocles-authored and the only source of the file gate's editor file, never the
  // query: a message sent without one attached no file. Attached terminal output is never the query either.
  const { context: ide, text: userText } = splitIdeContext(withoutTerminalAttachments(prompt));
  const activeFile = ide?.filePath ?? null;
  try {
    await memory.ensureInitialized();
    return await memory.buildInjectionContext({
      sessionId: sessionId || null,
      workspace: panel.memoryWorkspace(),
      activeFile,
      prompt: userText,
      live,
      promptIndex,
      ...(abortSignal ? { abortSignal } : {}),
    });
  } catch (err) {
    log('[PiAgentStart] memory injection failed: %O', err);
    return null;
  }
}

/**
 * The Compass status line and its change key. The key leaves out the relative "indexed" age,
 * which changes every minute, so the line is re-sent only when the state itself changes.
 */
export function buildCompassContext(panel: PanelGateContext): { text: string; key: string } | null {
  const compass = panel.compassService;
  if (!compass?.isEnabled) return null;
  try {
    const status = compass.getStatus();
    const lastMs = status.lastIndexedAt;
    let indexedAgo = 'never';
    if (lastMs) {
      const diffMin = Math.floor((Date.now() - lastMs) / 60_000);
      indexedAgo = diffMin < 1 ? 'just now' : diffMin < 60 ? `${diffMin}m ago` : `${Math.floor(diffMin / 60)}h ago`;
    }
    const isStale = lastMs ? Date.now() - lastMs > 30 * 60_000 : false;
    const failed = status.state === 'error' || status.state === 'failed';
    const errorText = failed && status.error ? status.error : '';
    const staleAttr = isStale ? ' stale="true"' : '';
    const errorAttr = errorText ? ` error="${escapeAttribute(errorText)}"` : '';
    const key = [status.state, status.nodeCount, status.edgeCount, isStale ? 'stale' : '', errorText].join('|');
    const xmlTag = `<damocles_compass state="${status.state}" nodes="${status.nodeCount}" edges="${status.edgeCount}" indexed="${indexedAgo}"${staleAttr}${errorAttr}/>`;
    if (failed) return { text: `${xmlTag}\nCompass is unavailable. Use Glob/Grep for code search.`, key };
    if (isStale) return { text: `${xmlTag}\nCompass graph is stale (indexed ${indexedAgo}). Verify Compass results with file reads.`, key };
    return { text: `${xmlTag}\nCompass is ready (${status.nodeCount} entities).`, key };
  } catch {
    return null;
  }
}

/**
 * The plan-mode change notice for a prompt whose system prompt will not correct what the model was last
 * told about plan mode. Reads the sections `buildAgentStartResult` wrote, so it runs after it.
 */
export function buildPlanModeNoticeResult(
  event: BeforeAgentStartEvent,
  panel: PanelGateContext,
  sessionManager: Pick<ProjectionReader, 'buildSessionProjection'>,
): BeforeAgentStartEventResult | undefined {
  const statement = mainPlanModeStatement(() =>
    buildPlanModeGuidance(panel.getPlanFilePath(), { teamEnabled: panel.isTeamEnabled?.() ?? false, webSearchEnabled: isWebSearchEnabled() }),
  );
  const message = planModeNoticeAtPromptStart(sessionManager.buildSessionProjection().messages, event.systemPromptOptions, panel.isPlanMode(), statement);
  return message ? { message } : undefined;
}

/** The submitted prompt that starts the run, or undefined for a run an extension's custom message starts. */
export function userPromptOf(event: BeforeAgentStartEvent): string | undefined {
  return event.messageType === 'user' ? event.prompt : undefined;
}

/**
 * The `before_agent_start` prompt handler for the pi path. Writes the Damocles
 * prompt into `event.systemPromptOptions` (replacing pi's boilerplate, preserving project context) and
 * returns what is new for this prompt (memories, notices, profile, a changed Compass status) as a
 * NON-displayed custom message whose `details` record what it carries. Dynamic context goes in the
 * message, never a section, so the cached prefix stays stable. No message when nothing is new.
 * `isLive` answers whether a panel still holds `sessionId`, re-checked after the memory build's await.
 */
export async function buildAgentStartResult(
  event: BeforeAgentStartEvent,
  panel: PanelGateContext,
  sessionId: string,
  sessionManager: ProjectionReader,
  isLive: () => boolean,
): Promise<BeforeAgentStartEventResult | undefined> {
  // Read before the first await: a Stop during the build ends the send this run belongs to.
  const stop = panel.startingRunSignal?.();
  const prompt = await buildDamoclesSystemPrompt(event, panel, sessionId, sessionManager);
  const options = event.systemPromptOptions;
  // Returning `systemPrompt` from this handler would set pi's `forceSystemPrompt` and kill every section.
  options.customPrompt = prompt.preamble;
  // pi removes a section by its absence and drops empty values instead of removing them, so a key this
  // build did not produce must be deleted. Rewriting the whole map also keeps the built order, and
  // discards any section an earlier handler wrote, which `extensionsOverride` in `pi-runtime.ts` makes
  // safe by leaving the Damocles extension as the only one pi dispatches events to.
  for (const name of Object.keys(options.sections)) delete options.sections[name];
  Object.assign(options.sections, prompt.sections);

  const result: BeforeAgentStartEventResult = {};
  const userPrompt = userPromptOf(event);
  // Memory and Compass context is keyed to a submitted prompt's index; a custom-message run has none.
  if (userPrompt === undefined) return result;
  const memoryEnabled = !!panel.memoryService?.isEnabled;
  const compass = buildCompassContext(panel);
  if (!memoryEnabled && !compass) return result;

  const live = readLiveInjections(sessionManager.buildSessionProjection().messages);
  // pi commits this prompt's user entry only after the handler returns, and adds no prompt before it.
  const branch = sessionManager.getBranch();
  const cancelNote = isCancelNoteDispatch(branch, userPrompt);
  const promptIndex = cancelNote ? nextPromptIndex(branch) - 1 : nextPromptIndex(branch);
  // A note gets no memory build of its own, as when it is steered into a running run; building one here
  // would overwrite the Injected Context record of the prompt it annotates.
  const memory = cancelNote ? null : await buildMemoryContext(panel, sessionId, userPrompt, live, promptIndex, stop);
  // A delete during the build detaches every holder first; a write now would recreate the deleted
  // session's injection database.
  if (!isLive()) return result;
  const compassText = compass && compass.key !== live.compassKey ? compass.text : '';
  const content = [memory?.text ?? '', compassText].filter((part) => part.length > 0).join('\n\n');

  if (content) {
    const details: ContextInjectionDetailsV1 = {
      ...(memory?.details ?? { v: 1, promptIndex, memories: [], notices: [], profile: false, compassKey: null }),
      compassKey: compassText && compass ? compass.key : null,
    };
    result.message = { customType: CONTEXT_INJECTION_CUSTOM_TYPE, content, display: false, details };
  }

  if (memory) {
    // Set after the join so the overlay shows the model's input byte for byte.
    const display = memory.display;
    display.exactText = content;
    display.compass = compass ? { state: compassText ? 'injected' : 'unchanged', text: compassText } : { state: 'disabled', text: '' };
    display.tokens.compass = estimateTokens(compassText);
    display.tokens.total = display.tokens.memories + display.tokens.notices + display.tokens.profile + display.tokens.compass;
    panel.postMessage({ type: 'memoryInjectionUpdate', promptIndex, data: display });
    if (sessionId) await panel.memoryService?.persistMemoryInjection(sessionId, promptIndex, display);
  }
  if (memoryEnabled && !cancelNote) panel.postMessage({ type: 'contextInjectionComplete', promptIndex });
  return result;
}
