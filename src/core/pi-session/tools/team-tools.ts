import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Type } from 'typebox';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { PiCodingAgentModule } from '../pi-loader';
import type { AgentMcpContext, TeamStop } from '../../team/types';
import type { ToolCatalogEntry } from '@shared/types/tools';
import { TEAM_TOOL_LABELS } from '@shared/team-tool-labels';
import { checkReviewActionPrecondition, checkSynthesisReadGate } from '../../team/review-gate';
import { VERIFICATION_SECTION } from '../../team/scratchpad';
import { nestedAgentsLackLine } from '../subagents/agent-toolset';
import { execSafe } from '../checkpoints/exec';
import { gitExecutable } from '../../git-executable';
import { GIT_HARDENING_ARGS } from '../../git-hardening';

/**
 * Native pi tools backing the multi-agent team system. Tool NAMES are snake_case (`create_team`,
 * `team_send_message`, …) so the Team webview cards key off them directly.
 *
 * Two builders: `buildTeamMainPiTools` (the main coordination tools the PRIMARY agent calls) and
 * `buildTeamAgentPiTools` (the `team_*` tools each TEAM AGENT calls). Both classify as auto-allow
 * coordination tools via `TEAM_MAIN_PI_TOOL_NAMES`/`TEAM_AGENT_PI_TOOL_NAMES`, added to the gate's
 * `GATEABLE_MODULE_NAMES`. They perform no writes and no arbitrary shell. `team_record_verification` is
 * the one exception and is limited to read-only `git rev-parse`/`git status` plus file reads for
 * fingerprinting. `TEAM_*_SPECS` are the single source of truth for the names + the Tools-panel catalog.
 */

const MIN_TASK_LENGTH = 20;
// The card shows the description on one line.
const MAX_DESCRIPTION_LENGTH = 60;
const MIN_SUMMARY_LENGTH = 20;
const MAX_MESSAGE_CONTENT_LENGTH = 32_768;
const MAX_SCRATCHPAD_CONTENT_LENGTH = 65_536;

interface ToolSpec {
  /** snake_case identity = `defineTool` name = active-set name (webview-card key parity). */
  name: string;
  /** Human-friendly Tools-panel label. */
  label: string;
  /** One-line Tools-panel blurb. */
  description: string;
}

/** Which role may call a team agent tool, so registration and the name lists read one table. */
type ToolAccess = 'lead' | 'specialist' | 'both';

interface AgentToolSpec extends ToolSpec {
  access: ToolAccess;
}

function admits(access: ToolAccess, role: 'lead' | 'specialist'): boolean {
  return access === 'both' || access === role;
}

/** Labels come from the shared map, which the webview cards also read, so the two cannot drift apart. */
function toSpec(entry: { name: string; description: string }): ToolSpec {
  const label = TEAM_TOOL_LABELS[entry.name];
  if (label === undefined) throw new Error(`Team tool '${entry.name}' has no entry in TEAM_TOOL_LABELS`);
  return { name: entry.name, label, description: entry.description };
}

const TEAM_MAIN_SPECS: readonly ToolSpec[] = [
  { name: 'create_team', description: 'Spin up a collaborative team of specialist agents.' },
  { name: 'get_team_status', description: 'Get the status of a running team.' },
  { name: 'cancel_team', description: 'Cancel a running team, aborting all agents.' },
  { name: 'resume_team', description: 'Continue a team a cancel interrupted.' },
].map(toSpec);

const TEAM_AGENT_ENTRIES: ReadonlyArray<{ name: string; access: ToolAccess; description: string }> = [
  { name: 'team_send_message', access: 'both', description: 'Send a direct message to a teammate.' },
  { name: 'team_read_messages', access: 'both', description: 'Read messages sent to you from teammates.' },
  { name: 'team_read_scratchpad', access: 'both', description: 'Read the shared scratchpad, with an unchanged marker for sections you already hold.' },
  { name: 'team_write_scratchpad', access: 'both', description: 'Write to the shared scratchpad.' },
  { name: 'team_get_status', access: 'both', description: 'Get the status of all team members.' },
  { name: 'team_spawn_specialist', access: 'lead', description: 'Spawn a specialist with a task.' },
  { name: 'team_redispatch_specialist', access: 'lead', description: 'Re-run a failed or cancelled specialist as a fresh attempt.' },
  { name: 'team_cancel_specialist', access: 'lead', description: 'Cancel a running specialist, or one never started that is not needed.' },
  { name: 'team_request_revision', access: 'lead', description: 'Send revision instructions.' },
  { name: 'team_approve_specialist', access: 'lead', description: 'Approve a specialist\'s work.' },
  { name: 'team_standby', access: 'specialist', description: 'Pause until peer content arrives.' },
  { name: 'team_report_complete', access: 'specialist', description: 'Signal work is done, enter awaiting-review.' },
  { name: 'team_flag_brief_conflict', access: 'specialist', description: 'Flag a hard conflict with the mission-brief.' },
  { name: 'team_resolve_brief_conflict', access: 'lead', description: 'Reconcile or dismiss a brief-conflict flag.' },
  { name: 'team_dismiss_review', access: 'lead', description: 'Dismiss an unsatisfied required review with a written reason.' },
  { name: 'team_record_verification', access: 'both', description: 'Record a verification run (full-suite or scoped) against the current tree fingerprint.' },
  { name: 'team_synthesize_result', access: 'lead', description: 'Submit the final team result.' },
];

export const TEAM_AGENT_SPECS: readonly AgentToolSpec[] = TEAM_AGENT_ENTRIES.map((entry) => ({
  ...toSpec(entry),
  access: entry.access,
}));

export const TEAM_MAIN_PI_TOOL_NAMES: readonly string[] = TEAM_MAIN_SPECS.map((s) => s.name);
/** The union of both roles: the consumers ask "is this a team tool at all", not "may this agent call it". */
export const TEAM_AGENT_PI_TOOL_NAMES: readonly string[] = TEAM_AGENT_SPECS.map((s) => s.name);

const NAMES_BY_ROLE: Readonly<Record<'lead' | 'specialist', readonly string[]>> = {
  lead: Object.freeze(TEAM_AGENT_SPECS.filter((s) => admits(s.access, 'lead')).map((s) => s.name)),
  specialist: Object.freeze(TEAM_AGENT_SPECS.filter((s) => admits(s.access, 'specialist')).map((s) => s.name)),
};

export function teamAgentPiToolNamesForRole(role: 'lead' | 'specialist'): readonly string[] {
  return NAMES_BY_ROLE[role];
}

/** A reviewer's shell cannot run a suite, so any ledger entry it recorded would vouch for a run that never happened. */
const REVIEWER_WITHHELD_TOOLS: ReadonlySet<string> = new Set(['team_record_verification']);

/** The `team_*` tools one agent may call. Both its active-set names and its definitions read this. */
export function teamAgentPiToolNames(agent: Pick<AgentMcpContext, 'role' | 'kind'>): readonly string[] {
  const names = teamAgentPiToolNamesForRole(agent.role);
  return agent.kind === 'reviewer' ? names.filter((name) => !REVIEWER_WITHHELD_TOOLS.has(name)) : names;
}

/** The Tools panel shows role, and `access` is where registration already states it. */
const ACCESS_PREFIX: Readonly<Record<ToolAccess, string>> = {
  lead: 'Lead-only: ',
  specialist: 'Specialist-only: ',
  both: '',
};

function catalogEntry(spec: ToolSpec, prefix: string): ToolCatalogEntry {
  return {
    name: spec.name,
    label: spec.label,
    description: `${prefix}${spec.description}`,
    group: 'team',
    toggleable: true,
  };
}

export const TEAM_TOOL_CATALOG: readonly ToolCatalogEntry[] = [
  ...TEAM_MAIN_SPECS.map((s) => catalogEntry(s, '')),
  ...TEAM_AGENT_SPECS.map((s) => catalogEntry(s, ACCESS_PREFIX[s.access])),
];

function textResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: 'text', text }], details: undefined };
}

/** The runtime marker and the tool description both quote this, so a reword cannot make them disagree. */
export const UNCHANGED_MARKER_PREFIX = 'unchanged since you last read it (version';

/** Names the version and rules out "empty" and "not found", the two readings that would trigger a re-read loop. */
function unchangedMarker(version: number): string {
  return `${UNCHANGED_MARKER_PREFIX} ${version}). Content withheld to save context. This section is current, it is not empty and it is not missing.`;
}

/**
 * The SDK team tools returned `{ content, isError: true }` so the model read the error text and the
 * card rendered failed. pi has no result-level `isError`. A tool signals an error by THROWING (the
 * runtime turns the thrown message into the error tool result the model reads). `TeamToolError` carries
 * the same message text; every error/validation branch throws it instead of returning a flagged result.
 */
class TeamToolError extends Error {}

function requireReviewRoundReady(
  ctx: AgentMcpContext,
  action: 'approve' | 'revise',
): void {
  const decision = checkReviewActionPrecondition(
    ctx.getPendingSpecialistNames(),
    ctx.getNonSettledSpecialistDetails(),
    ctx.isReviewRoundReady(),
    action,
  );
  if (!decision.ok) throw new TeamToolError(decision.error);
}

/** The TeamService surface the main tools drive (blocking: `createTeam` and `resumeTeam` return the synthesis). */
export interface TeamServiceRef {
  createTeam: (config: {
    title: string;
    brief: string;
    agents: Array<{ name: string; role: 'lead' | 'specialist' }>;
  }) => Promise<string>;
  /** Throws the resume validation errors verbatim. */
  resumeTeam: (teamId: string, message: string | undefined, toolCallId: string) => Promise<string>;
  getTeamStatus: (teamId: string) => Record<string, unknown> | null;
  /** Resolves to the tool result text; rejects when the team is not running. */
  cancelTeam: (teamId: string) => Promise<string>;
  /** Record the spawning `create_team` tool-call id, which the parent's invocation entry carries. */
  setPendingToolUseId: (toolUseId: string) => void;
  /** Stop the active team for `stop`; the blocked `create_team` or `resume_team` call returns its partial result. */
  cancelActiveTeam: (stop: TeamStop) => void;
}

const createTeamSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 200, description: 'Short team label (≤200 chars). Detailed intent goes in `brief`, not here.' }),
    brief: Type.String({ minLength: 1, maxLength: MAX_SCRATCHPAD_CONTENT_LENGTH, description: 'Authoritative specification for the team, the single source of truth (spec / acceptance criteria / architecture). Put ALL detailed intent HERE, never in title.' }),
    agents: Type.Array(
      Type.Object(
        {
          name: Type.String({ description: 'Agent name (e.g., "architect")' }),
          role: Type.Union(
            [Type.Literal('lead'), Type.Literal('specialist')],
            { description: 'lead orchestrates + synthesizes; specialist does the work' },
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 2, maxItems: 5, description: 'Team roster. 2-5 agents, exactly one lead' },
    ),
  },
  { additionalProperties: false },
);

const getTeamStatusSchema = Type.Object(
  { team_id: Type.String({ description: 'Team ID' }) },
  { additionalProperties: false },
);

const cancelTeamSchema = Type.Object(
  { team_id: Type.String({ description: 'Team ID to cancel' }) },
  { additionalProperties: false },
);

const resumeTeamSchema = Type.Object(
  {
    team_id: Type.String({ description: 'The team_id of the interrupted team' }),
    message: Type.Optional(Type.String({ maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Optional note for the lead. The lead continues its planned work (or starts its task again if it stopped before it began) and does what the note asks: it follows the note where the note explicitly changes or replaces a planned step, and ends planned work early only on an explicit instruction in the note to stop, skip or drop it. Omit it for a plain continue.' })),
  },
  { additionalProperties: false },
);

type CreateTeamAgent = { name: string; role: 'lead' | 'specialist' };

/** Build the 4 main team coordination tools the PRIMARY agent calls (blocking `create_team` and `resume_team`). */
export function buildTeamMainPiTools(pi: PiCodingAgentModule, teamService: TeamServiceRef): ToolDefinition[] {
  return [
    pi.defineTool<typeof createTeamSchema, undefined>({
      name: 'create_team',
      label: 'create_team',
      description:
        'Create a collaborative team of specialist agents that work together on complex tasks. They message each other and share a scratchpad while the lead orchestrates and synthesizes the result. Use when a task benefits from multiple perspectives or an independent set of eyes, whether or not the work can run in parallel. Put the authoritative spec / acceptance criteria / architecture in `brief` (the team\'s single source of truth). Keep `title` a short label, never a place to smuggle detailed intent. Team agent models and reasoning effort are user-configured in settings (per role: lead, implementor, reviewer); you do not choose them. Blocks until team completes. ' + nestedAgentsLackLine(),
      parameters: createTeamSchema,
      execute: async (toolCallId, input, signal) => {
        const agents = input.agents as CreateTeamAgent[];
        const leads = agents.filter((a) => a.role === 'lead');
        if (leads.length !== 1) {
          throw new TeamToolError(`Team must have exactly 1 lead agent, got ${leads.length}`);
        }
        // Tie the team to this `create_team` tool-call id, and wire ESC: aborting
        // the tool aborts the whole team (the team then synthesizes partial results and returns them).
        teamService.setPendingToolUseId(toolCallId);
        // Every owner that aborts the turn for another cause stops the team with that cause first, and the first stop wins.
        const onAbort = (): void => teamService.cancelActiveTeam('user');
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const result = await teamService.createTeam({
            title: input.title,
            brief: input.brief,
            agents: agents.map((a) => ({ name: a.name, role: a.role })),
          });
          return textResult(result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new TeamToolError(`Team failed: ${msg}`);
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      },
    }),

    pi.defineTool<typeof getTeamStatusSchema, undefined>({
      name: 'get_team_status',
      label: 'get_team_status',
      description: 'Get the current status of a running team.',
      parameters: getTeamStatusSchema,
      execute: async (_id, input) => {
        const status = teamService.getTeamStatus(input.team_id);
        if (!status) throw new TeamToolError(`Team "${input.team_id}" not found`);
        return textResult(JSON.stringify(status, null, 2));
      },
    }),

    pi.defineTool<typeof cancelTeamSchema, undefined>({
      name: 'cancel_team',
      label: 'cancel_team',
      description: 'Cancel a running team, aborting all agents.',
      parameters: cancelTeamSchema,
      execute: async (_id, input) => {
        try {
          return textResult(await teamService.cancelTeam(input.team_id));
        } catch (err) {
          throw new TeamToolError(err instanceof Error ? err.message : String(err));
        }
      },
    }),

    pi.defineTool<typeof resumeTeamSchema, undefined>({
      name: 'resume_team',
      label: 'resume_team',
      description:
        'Continue a team that a cancel interrupted, from where it stopped: the lead and every specialist that was working pick up their own conversations, and approved work stays done. Pass the team_id from the cancelled result or the interruption notice, and an optional message for the lead. Use it only when the user asks to continue the team. Blocks until the team completes and returns its synthesis, like create_team.',
      parameters: resumeTeamSchema,
      execute: async (toolCallId, input, signal) => {
        if (signal?.aborted) {
          throw new TeamToolError(`The resume of team "${input.team_id}" was stopped before it started; it can still be resumed.`);
        }
        // Wired like create_team: aborting the tool cancels the resumed team, which returns its partial synthesis.
        const onAbort = (): void => teamService.cancelActiveTeam('user');
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          return textResult(await teamService.resumeTeam(input.team_id, input.message, toolCallId));
        } catch (err) {
          throw new TeamToolError(err instanceof Error ? err.message : String(err));
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }
      },
    }),
  ];
}

const teamSendMessageSchema = Type.Object(
  {
    to: Type.String({ description: 'Recipient agent name' }),
    content: Type.String({ maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Message content' }),
  },
  { additionalProperties: false },
);

const teamReadMessagesSchema = Type.Object(
  { since: Type.Optional(Type.Number({ description: 'Timestamp. Only return messages after this time' })) },
  { additionalProperties: false },
);

const teamReadScratchpadSchema = Type.Object(
  { section: Type.Optional(Type.String({ description: 'Section name to read (omit for all sections)' })) },
  { additionalProperties: false },
);

const teamWriteScratchpadSchema = Type.Object(
  {
    section: Type.String({ minLength: 1, maxLength: 128, description: 'Section name (key)' }),
    content: Type.String({ minLength: 1, maxLength: MAX_SCRATCHPAD_CONTENT_LENGTH, description: 'Content to write' }),
  },
  { additionalProperties: false },
);

const teamGetStatusSchema = Type.Object({}, { additionalProperties: false });

// Required with kind 'reviewer' and rejected otherwise; the runner enforces both, since the schema cannot tie a field to `kind`.
const reviewsParam = Type.Optional(Type.Array(Type.String({ minLength: 1 }), {
  description: "Reviewer only, and required for one: the roster implementors whose work this reviewer reviews and signs off. Its verdicts gate their approval. Pass [] for a reviewer of no implementor's code. Omit it for an implementor.",
}));

const descriptionParam = Type.String({
  minLength: 1,
  maxLength: MAX_DESCRIPTION_LENGTH,
  description: "A short (3-5 word) label for the specialist's card, e.g. \"Fix trust fence gaps\". The user sees it; the specialist does not.",
});

const teamSpawnSpecialistSchema = Type.Object(
  {
    name: Type.String({ description: 'Specialist name from the team roster' }),
    description: descriptionParam,
    task: Type.String({ minLength: MIN_TASK_LENGTH, description: 'Self-contained task assignment with file paths, what to change, and done criteria' }),
    // REQUIRED (not optional): the lead must consciously classify every specialist. An omitted `kind`
    // fails schema validation so the model self-corrects on retry. The resolver defaults to 'implementor'
    // only as an internal safety net for non-tool call paths. Do NOT relax this to optional.
    kind: Type.Union(
      [Type.Literal('implementor'), Type.Literal('reviewer')],
      { description: 'implementor = writes or changes code; reviewer = code review / QA / audit / devil\'s-advocate. Selects which role slot\'s configured model and reasoning effort the specialist runs under.' },
    ),
    profile: Type.Optional(Type.String({ description: 'Optional agent profile ID for domain expertise (e.g., "engineering-backend-architect"). See the profile catalog in your system prompt for available IDs.' })),
    reviews: reviewsParam,
  },
  { additionalProperties: false },
);

const teamRedispatchSpecialistSchema = Type.Object(
  {
    name: Type.String({ description: 'Specialist name from the team roster' }),
    description: descriptionParam,
    task: Type.String({ minLength: MIN_TASK_LENGTH, description: 'Self-contained task assignment with file paths, what to change, and done criteria' }),
    // REQUIRED (not optional): re-dispatch is a conscious re-classification of the specialist. An omitted
    // `kind` fails schema validation so the model self-corrects on retry. Mirrors team_spawn_specialist.
    kind: Type.Union(
      [Type.Literal('implementor'), Type.Literal('reviewer')],
      { description: 'implementor = writes or changes code; reviewer = code review / QA / audit / devil\'s-advocate. Selects which role slot\'s configured model and reasoning effort the specialist runs under.' },
    ),
    profile: Type.Optional(Type.String({ description: 'Optional agent profile ID for domain expertise (e.g., "engineering-backend-architect"). See the profile catalog in your system prompt for available IDs.' })),
    reviews: reviewsParam,
  },
  { additionalProperties: false },
);

const teamCancelSpecialistSchema = Type.Object(
  { name: Type.String({ description: 'Name of the specialist to cancel' }) },
  { additionalProperties: false },
);

const teamRequestRevisionSchema = Type.Object(
  {
    name: Type.String({ description: 'Specialist name' }),
    feedback: Type.String({ minLength: 10, maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Specific corrections: what to fix, why, and done criteria' }),
  },
  { additionalProperties: false },
);

const teamApproveSpecialistSchema = Type.Object(
  { name: Type.String({ description: 'Specialist name to approve' }) },
  { additionalProperties: false },
);

const teamStandbySchema = Type.Object({}, { additionalProperties: false });

const teamReportCompleteSchema = Type.Object(
  {
    summary: Type.String({
      minLength: MIN_SUMMARY_LENGTH,
      maxLength: MAX_MESSAGE_CONTENT_LENGTH,
      description: 'Your sign-off: what you delivered, what you verified, and what you are leaving open. This is the last thing you say, not a restatement of your scratchpad section, which the lead reads on its own.',
    }),
    verdicts: Type.Optional(Type.Array(
      Type.Object(
        {
          implementor: Type.String({ minLength: 1, description: 'An implementor you review' }),
          verdict: Type.Union(
            [Type.Literal('approve'), Type.Literal('changes_requested')],
            { description: 'approve, or changes_requested backed by findings in your scratchpad section' },
          ),
        },
        { additionalProperties: false },
      ),
      { description: 'Reviewers with declared implementors only: one verdict for each implementor you review. Leave out an implementor that has landed no work yet (it has never reported complete or entered review), since there is nothing to judge.' },
    )),
  },
  { additionalProperties: false },
);

const teamFlagBriefConflictSchema = Type.Object(
  {
    detail: Type.String({ minLength: 10, maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'What conflicts with the authoritative mission-brief: the brief requirement, the conflicting task/contract/peer work, and why they are incompatible' }),
  },
  { additionalProperties: false },
);

const teamResolveBriefConflictSchema = Type.Object(
  {
    name: Type.String({ description: 'Specialist whose brief-conflict flag you are resolving' }),
    resolution: Type.String({ minLength: 10, maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Written rationale: how the conflict is reconciled, or why it is dismissed' }),
  },
  { additionalProperties: false },
);

const teamDismissReviewSchema = Type.Object(
  {
    reviewer: Type.String({ description: 'The reviewer whose review you are dismissing' }),
    implementor: Type.String({ description: 'The implementor the review covers' }),
    reason: Type.String({ minLength: 10, maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Written reason for approving this work without the review. The system puts it at the top of the team result' }),
  },
  { additionalProperties: false },
);

const teamRecordVerificationSchema = Type.Object(
  {
    command: Type.String({ minLength: 1, maxLength: 500, description: 'The exact verification command you ran (e.g. "npx vitest run")' }),
    result: Type.Union(
      [Type.Literal('pass'), Type.Literal('fail')],
      { description: 'Whether the run passed' },
    ),
    // NO fingerprint field, deliberately: the tool computes the tree fingerprint itself from git state.
    // A self-reported fingerprint can be wrong or stale, and a wrong fingerprint makes a reused result
    // unsound, turning the evidence back into the bare claim this ledger exists to replace.
    failures: Type.Optional(Type.String({ maxLength: MAX_MESSAGE_CONTENT_LENGTH, description: 'Summary of failing tests when result is "fail" (names + assertion, not full output)' })),
  },
  { additionalProperties: false },
);

/** Marks a ledger entry whose tree state could not be established (untrusted or non-git cwd, or a git failure). */
const UNVERIFIABLE_FINGERPRINT = 'unverifiable';

/** The folder a team works in. `isTrusted` is read on every fingerprint, because trust can be granted mid-run. */
export interface TeamToolWorkspace {
  readonly cwd: string;
  isTrusted(): boolean;
}

export const MAX_FINGERPRINTED_FILES = 2_000;

/**
 * A fingerprint of the working tree: the HEAD commit plus a hash over every dirty path reported by
 * `git status` and the current content of each one. Any edit, tracked or untracked, staged
 * or not, changes it, which is what makes reusing a peer's recorded result safe rather than a
 * correctness bandaid: a pass recorded before an edit can never satisfy a check after it.
 *
 * Every git flag here is load-bearing, and each one guards against the SAME failure: a path the code
 * cannot open, whose read error is swallowed, leaving the hash covering only status lines and therefore
 * byte-identical across a real edit. That degrades silently into a permanently reusable stale pass.
 *  - `-uall`: git otherwise COLLAPSES an untracked directory to a single `?? dir/` line, hiding every
 *    file inside it.
 *  - `-z`: git otherwise C-quotes any path with non-ASCII, spaces or control chars (`"sm\303\266ke.txt"`),
 *    so the raw bytes do not name a real file. NUL-separated records are unambiguous and unquoted.
 *  - paths resolved against `--show-toplevel`, NOT `cwd`: porcelain paths are always relative to the
 *    repository root, so any workspace opened at a subdirectory would resolve every path to a
 *    nonexistent file.
 * Directories are skipped explicitly rather than left to a swallowed read error, so a genuinely
 * unreadable file is not silently indistinguishable from a directory entry.
 *
 * Git runs the repository's own config (`core.fsmonitor`, filter drivers) as commands, so an untrusted
 * folder gets no git process at all, and a trusted one still overrides `core.fsmonitor` as Compass does.
 *
 * Fail-soft by contract: an untrusted or non-git cwd, or any git error, yields `UNVERIFIABLE_FINGERPRINT` rather than
 * throwing, so recording never breaks an agent's turn. Fail-soft means VISIBLY degraded. Exceeding
 * `MAX_FINGERPRINTED_FILES` also yields `UNVERIFIABLE_FINGERPRINT`, because a hash that silently
 * ignores everything past the cap looks exactly as authoritative as a complete one.
 */
async function computeTreeFingerprint({ cwd, isTrusted }: TeamToolWorkspace): Promise<string> {
  if (!isTrusted()) return UNVERIFIABLE_FINGERPRINT;
  const git = (args: string[]) => execSafe(gitExecutable, [...GIT_HARDENING_ARGS, ...args], undefined, cwd);
  const top = await git(['rev-parse', '--show-toplevel']);
  const head = await git(['rev-parse', 'HEAD']);
  const status = await git(['status', '--porcelain', '-uall', '-z']);
  if (!top.ok || !head.ok || !status.ok) return UNVERIFIABLE_FINGERPRINT;
  const root = top.value.stdout.trim();

  const records = status.value.stdout.split('\0').filter(Boolean);
  const hash = crypto.createHash('sha256');
  hash.update(head.value.stdout.trim());
  let fingerprinted = 0;
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    // Porcelain v1 -z: 2 status chars, a space, then the unquoted path. A rename/copy emits the ORIGIN
    // path as the next record; consume it here so it is never mistaken for a status record of its own.
    const rel = record.slice(3);
    if (record.startsWith('R') || record.startsWith('C')) i++;
    if (++fingerprinted > MAX_FINGERPRINTED_FILES) return UNVERIFIABLE_FINGERPRINT;
    hash.update(record);
    const filePath = path.resolve(root, rel);
    try {
      if ((await fsp.stat(filePath)).isDirectory()) continue;
      hash.update(await fsp.readFile(filePath));
    } catch {
      // Deleted or unreadable: the status record itself already registers the change.
    }
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * How many ledger entries a record call echoes back. The whole ledger goes into the tool result, so an
 * uncapped echo re-injects the full history into context on every single record. The recent entries are
 * what a redundancy check keys on; older ones are stale by fingerprint anyway.
 */
const LEDGER_ECHO_ENTRIES = 25;

function renderLedgerTail(ledger: string): string {
  const lines = ledger.split('\n').filter(Boolean);
  if (lines.length <= LEDGER_ECHO_ENTRIES) return ledger;
  const hidden = lines.length - LEDGER_ECHO_ENTRIES;
  return `…and ${hidden} earlier ${hidden === 1 ? 'entry' : 'entries'} (read the \`verification\` scratchpad section for the full ledger)\n${lines.slice(-LEDGER_ECHO_ENTRIES).join('\n')}`;
}

/** Leading tokens that make up a bare runner invocation (`npx vitest run`, `npm test`, `pnpm jest`). */
const RUNNER_TOKENS = new Set(['npx', 'npm', 'pnpm', 'yarn', 'bun', 'run', 'test', 'exec', '--', 'vitest', 'jest', 'mocha', 'ava']);

/**
 * Flags whose FOLLOWING argument narrows a run to a subset of tests. `-t "storm"` carries no path
 * separator, so a path-shaped heuristic alone would wave it through as full-suite.
 */
const SCOPING_FLAGS = new Set(['-t', '--testNamePattern', '--project', '--dir', '--shard', '--related']);

/**
 * Whether a verification command covers the whole suite.
 *
 * Deliberately conservative: `scope` is the field a peer keys "this run is provably redundant, skip it"
 * on, so mislabelling a filtered run as full-suite lets the next agent skip the real suite on the
 * strength of ten tests, the ledger asserting something false. Only a BARE runner invocation counts as
 * full-suite; the leading runner tokens are consumed, and any positional left over is treated as a
 * filter regardless of shape, because a Vitest positional is a name pattern and need not look like a
 * path. A named script (`npm run test:unit`) is scoped too: its contents are unknowable from here.
 */
function isFullSuiteCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length && RUNNER_TOKENS.has(tokens[i]!)) i++;
  const args = tokens.slice(i);
  return !args.some((a, n) => !a.startsWith('-') || SCOPING_FLAGS.has(a) || SCOPING_FLAGS.has(args[n - 1] ?? ''));
}

const teamSynthesizeResultSchema = Type.Object(
  {
    result: Type.String({ description: 'Summary of what was accomplished, files changed, decisions made, verification results, remaining work. Cover each without padding' }),
  },
  { additionalProperties: false },
);

/**
 * Build every `team_*` tool a team agent can call, both roles, closing over its `AgentMcpContext`. The
 * workspace is passed in (the `createEditTool(pi, cwd, diff)` pattern) because `team_record_verification` computes
 * its own tree fingerprint from git state, the one team tool that needs to see the filesystem.
 *
 * Production calls `buildTeamAgentPiTools`, which filters this set by role. Keeping the two apart lets a
 * caller supply the role it wants to test, and gives the registration guard one place to run.
 */
export function buildAllTeamAgentPiTools(pi: PiCodingAgentModule, ctx: AgentMcpContext, workspace: TeamToolWorkspace): ToolDefinition[] {
  const tools = [
    pi.defineTool<typeof teamSendMessageSchema, undefined>({
      name: 'team_send_message',
      label: 'team_send_message',
      description: 'Send a direct message to a teammate by name. Use to report results, ask questions, or send corrections.',
      parameters: teamSendMessageSchema,
      execute: async (_id, input) => {
        if (input.to === ctx.agentName) {
          throw new TeamToolError('Cannot send a message to yourself');
        }
        const names = ctx.getAgentNames();
        if (!names.includes(input.to)) {
          throw new TeamToolError(`Unknown agent "${input.to}". Team members: ${names.join(', ')}`);
        }
        const deliverable = ctx.checkMessageDeliverable(input.to);
        if (!deliverable.ok) {
          throw new TeamToolError(deliverable.error ?? `Cannot message '${input.to}'`);
        }
        const msg = ctx.messageBus.send(ctx.agentName, input.to, input.content);
        return textResult(`Message sent (id: ${msg.messageId})`);
      },
    }),

    pi.defineTool<typeof teamReadMessagesSchema, undefined>({
      name: 'team_read_messages',
      label: 'team_read_messages',
      description: 'Read messages sent to you from teammates.',
      parameters: teamReadMessagesSchema,
      execute: async (_id, input) => {
        const messages = ctx.messageBus.getInbox(ctx.agentName, input.since);
        if (messages.length === 0) return textResult('No new messages.');
        const formatted = messages.map((m) => ({
          from: m.from,
          content: m.content,
          timestamp: m.timestamp,
          id: m.messageId,
        }));
        return textResult(JSON.stringify(formatted));
      },
    }),

    pi.defineTool<typeof teamReadScratchpadSchema, undefined>({
      name: 'team_read_scratchpad',
      label: 'team_read_scratchpad',
      description:
        'Read the shared scratchpad. Optionally read a specific section. Sections you have not read, and sections a peer has ' +
        'written since you last read them, come back in full. A section you already hold at its current version comes back with ' +
        `its \`content\` field replaced by a marker beginning "${UNCHANGED_MARKER_PREFIX} N)". That marker means the ` +
        'section exists, is current and is not empty: the full text is already earlier in your context, so scroll back to it. ' +
        'Re-reading a marked section returns the same marker and gains you nothing. A section that is genuinely absent returns ' +
        '"Section \'name\' not found." instead, and an untouched scratchpad returns "Scratchpad is empty.". ' +
        `The \`${VERIFICATION_SECTION}\` section also carries \`currentFingerprint\`, the working tree's fingerprint now: only a ` +
        'ledger entry stamped with that fingerprint vouches for the current tree.',
      parameters: teamReadScratchpadSchema,
      execute: async (_id, input) => {
        if (input.section) {
          const entry = ctx.scratchpad.get(input.section);
          if (!entry) return textResult(`Section "${input.section}" not found.`);
          // Read before markRead, which would raise the recorded version and erase the signal.
          const known = ctx.scratchpad.hasCurrentRead(ctx.agentName, input.section);
          ctx.scratchpad.markRead(ctx.agentName, input.section);
          ctx.scratchpad.recordReadOutcome(ctx.agentName, known ? 'marker' : 'full');
          const content = known ? unchangedMarker(entry.version) : entry.content;
          const read = { section: entry.section, content, author: entry.author, version: entry.version };
          return textResult(JSON.stringify(entry.section === VERIFICATION_SECTION ? { ...read, currentFingerprint: await computeTreeFingerprint(workspace) } : read));
        }
        const all = ctx.scratchpad.getAll();
        if (all.length === 0) return textResult('Scratchpad is empty.');
        // Read before markAllRead, which would raise every recorded version and erase the signal.
        const known = all.map((e) => ctx.scratchpad.hasCurrentRead(ctx.agentName, e.section));
        ctx.scratchpad.markAllRead(ctx.agentName);
        for (const wasKnown of known) ctx.scratchpad.recordReadOutcome(ctx.agentName, wasKnown ? 'marker' : 'full');
        const currentFingerprint = all.some((e) => e.section === VERIFICATION_SECTION) ? await computeTreeFingerprint(workspace) : undefined;
        const payload = all.map((e, i) => ({
          section: e.section,
          content: known[i] ? unchangedMarker(e.version) : e.content,
          author: e.author,
          version: e.version,
          ...(e.section === VERIFICATION_SECTION ? { currentFingerprint } : {}),
        }));
        return textResult(JSON.stringify(payload));
      },
    }),

    pi.defineTool<typeof teamWriteScratchpadSchema, undefined>({
      name: 'team_write_scratchpad',
      label: 'team_write_scratchpad',
      description: 'Write to the shared scratchpad. Use for API contracts, file ownership, architecture decisions, and shared findings that other agents need.',
      parameters: teamWriteScratchpadSchema,
      execute: async (_id, input) => {
        const { version } = ctx.scratchpad.set(input.section, input.content, ctx.agentName);
        return textResult(`Written to '${input.section}' (version ${version})`);
      },
    }),

    pi.defineTool<typeof teamGetStatusSchema, undefined>({
      name: 'team_get_status',
      label: 'team_get_status',
      description: 'Get the current status of all team members.',
      parameters: teamGetStatusSchema,
      execute: async () => {
        const status = ctx.getTeamStatus();
        return textResult(JSON.stringify(status, null, 2));
      },
    }),

    pi.defineTool<typeof teamSpawnSpecialistSchema, undefined>({
      name: 'team_spawn_specialist',
      label: 'team_spawn_specialist',
      description: `Spawn a specialist with a self-contained task assignment. Lead-only. The task must include file paths, what to change, and done criteria. Specialists cannot see your context. Set \`kind\`: 'implementor' for a specialist that writes or changes code, 'reviewer' for one whose job is review / QA / audit / devil's-advocate (it reads and judges, writes no code). \`kind\` selects which role settings (implementor vs reviewer) apply; the model and reasoning effort for each role are user-configured in settings, not chosen by you. A reviewer must declare \`reviews\`, the implementors whose work it reviews and signs off ([] for a reviewer of no implementor's code): it then reports an approve or changes_requested verdict per implementor, which gates their approval. Omit \`reviews\` for an implementor; implementor to implementor cross-review stays advisory. Each roster name can only be spawned once. To re-run a specialist that failed or was cancelled, use team_redispatch_specialist instead.`,
      parameters: teamSpawnSpecialistSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        const briefGate = ctx.checkBriefReadGate();
        if (!briefGate.ok) {
          throw new TeamToolError(briefGate.error ?? 'Read the mission-brief section before spawning.');
        }
        const agentId = ctx.startSpecialist(input.name, input.description, input.task, input.profile, input.kind, input.reviews);
        return textResult(`Specialist '${input.name}' spawned (id: ${agentId})${input.profile ? ` with profile '${input.profile}'` : ''}`);
      },
    }),

    pi.defineTool<typeof teamRedispatchSpecialistSchema, undefined>({
      name: 'team_redispatch_specialist',
      label: 'team_redispatch_specialist',
      description: `Re-run a \`failed\` or \`cancelled\` specialist as a fresh attempt. Lead-only. Reuses the same agentId and preserves the prior transcript, while per-attempt bookkeeping (review rounds, standby/nudge state) is reset so a full fresh review round can complete. Provide a self-contained task (it can differ from the original) and set \`kind\` and \`reviews\` as on team_spawn_specialist; a reviewer redispatched without \`reviews\` keeps its previous pairs, and a redispatch may not drop a pair whose review of landed work is unsatisfied (dismiss that review with team_dismiss_review first). A \`completed\` specialist is terminal: its session has ended and no tool reopens it, so give follow-up work to a pending roster specialist or record it as remaining work. The MAX_AGENTS concurrent-agent cap applies.`,
      parameters: teamRedispatchSpecialistSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        const briefGate = ctx.checkBriefReadGate();
        if (!briefGate.ok) {
          throw new TeamToolError(briefGate.error ?? 'Read the mission-brief section before spawning.');
        }
        const agentId = ctx.redispatchSpecialist(input.name, input.description, input.task, input.profile, input.kind, input.reviews);
        return textResult(`Specialist '${input.name}' re-dispatched (id: ${agentId})${input.profile ? ` with profile '${input.profile}'` : ''}`);
      },
    }),

    pi.defineTool<typeof teamCancelSpecialistSchema, undefined>({
      name: 'team_cancel_specialist',
      label: 'team_cancel_specialist',
      description: 'Cancel a specialist that is running and stuck or no longer needed, or one that was never started and is not needed. Lead-only. A running specialist is terminated, and either one is marked as cancelled.',
      parameters: teamCancelSpecialistSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        const status = ctx.getTeamStatus();
        const agents = status['agents'] as Array<{ name: string; toolCallCount: number; status: string }>;
        const target = agents.find((a) => a.name === input.name);
        if (target && target.status === 'running' && target.toolCallCount > 0) {
          const lastCancelAttempt = ctx.getCancelAttemptTimestamp?.(input.name);
          if (!lastCancelAttempt || Date.now() - lastCancelAttempt > 30_000) {
            ctx.recordCancelAttempt?.(input.name);
            throw new TeamToolError(
              `Specialist "${input.name}" is actively working (${target.toolCallCount} tool calls). ` +
                `Call team_cancel_specialist again within 30 seconds to confirm cancellation. ` +
                `Consider checking their scratchpad first. They may be about to post findings.`,
            );
          }
        }
        ctx.cancelSpecialist(input.name);
        return textResult(`Specialist '${input.name}' cancelled.`);
      },
    }),

    pi.defineTool<typeof teamRequestRevisionSchema, undefined>({
      name: 'team_request_revision',
      label: 'team_request_revision',
      description: 'Send revision instructions to a specialist in awaiting-review status. Lead-only. Max 2 rounds per specialist.',
      parameters: teamRequestRevisionSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') throw new TeamToolError('Only the lead agent can use this tool');
        requireReviewRoundReady(ctx, 'revise');
        ctx.requestRevision(input.name, input.feedback);
        return textResult(`Revision request sent to "${input.name}". They will resume and apply corrections.`);
      },
    }),

    pi.defineTool<typeof teamApproveSpecialistSchema, undefined>({
      name: 'team_approve_specialist',
      label: 'team_approve_specialist',
      description: 'Approve a specialist\'s work after reviewing their scratchpad section. Lead-only. Moves the specialist to completed status. You MUST call this or team_request_revision for every specialist in awaiting-review before you can synthesize. Approve implementors before their reviewers: an implementor needs each reviewer\'s current approve verdict or a dismissed review, and a reviewer is approved only once every implementor it reviews is final.',
      parameters: teamApproveSpecialistSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') throw new TeamToolError('Only the lead agent can use this tool');
        requireReviewRoundReady(ctx, 'approve');
        ctx.approveSpecialist(input.name);
        const remaining = ctx.getUnreviewedSpecialistNames();
        const pending = ctx.getPendingSpecialistNames();
        let suffix: string;
        if (remaining.length > 0) {
          suffix = ` Still awaiting review: ${remaining.join(', ')}.`;
        } else if (pending.length > 0) {
          suffix = ` All dispatched specialists reviewed. Pending (never dispatched): ${pending.join(', ')}. ` +
            `Either spawn them with team_spawn_specialist or cancel them with team_cancel_specialist before synthesizing.`;
        } else {
          suffix = ' All specialists reviewed. You may now call team_synthesize_result.';
        }
        return textResult(`Specialist '${input.name}' approved and completed.${suffix}`);
      },
    }),

    pi.defineTool<typeof teamStandbySchema, undefined>({
      name: 'team_standby',
      label: 'team_standby',
      description: 'Enter standby ONLY while waiting for a specific peer scratchpad section or message. Calling this tool ends your turn, so it is the last thing you do in that turn. You then wait at zero cost until a teammate messages you or a scratchpad notice arrives. Standby is the only state in which scratchpad update notifications wake you. While you are working, read shared state with team_read_scratchpad instead. If a message is already queued when your turn ends, you keep running so you can handle it. This is NOT a terminal "my work is done" state. Call team_report_complete for that, never team_standby.',
      parameters: teamStandbySchema,
      execute: async () => {
        if (ctx.role === 'lead') throw new TeamToolError('Lead agents do not use standby');
        ctx.enterStandby(ctx.agentName);
        return textResult('Standby requested, so the turn ends here unless a message is already queued, and new peer content resumes you.');
      },
    }),

    pi.defineTool<typeof teamReportCompleteSchema, undefined>({
      name: 'team_report_complete',
      label: 'team_report_complete',
      description: 'Signal that your work is done and enter awaiting-review state, passing your closing summary in `summary`. This is the MANDATED terminal action once your deliverable is complete and verified. It must be your final call, never team_standby. The lead will review your scratchpad section and either approve your work (auto-released on synthesis) or send a revision request. A reviewer with declared implementors must first read the current version of every section they authored, and must pass `verdicts`: one approve or changes_requested per implementor it reviews that has landed work (reported complete or entered review), each changes_requested backed by findings in its scratchpad section.',
      parameters: teamReportCompleteSchema,
      execute: async (_id, input) => {
        if (ctx.role === 'lead') throw new TeamToolError('Lead agents do not report complete');
        ctx.reportComplete(ctx.agentName, input.summary, input.verdicts);
        return textResult('Entering awaiting-review. The lead will review your work.');
      },
    }),

    pi.defineTool<typeof teamFlagBriefConflictSchema, undefined>({
      name: 'team_flag_brief_conflict',
      label: 'team_flag_brief_conflict',
      description: 'Specialist-only HARD STOP: raise a conflict between the authoritative `mission-brief` and the lead\'s contract, your task, or a peer\'s work. Records an open conflict that BLOCKS the lead from synthesizing until it is reconciled, and messages the lead. After calling this, message the lead and enter team_standby. Do not proceed on the conflicting work and never bury the conflict in a report footnote.',
      parameters: teamFlagBriefConflictSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'specialist') {
          throw new TeamToolError('Only a specialist can flag a brief conflict');
        }
        ctx.flagBriefConflict(ctx.agentName, input.detail);
        return textResult('Brief conflict flagged. The lead has been notified and cannot synthesize until it is reconciled. Message the lead and enter team_standby now.');
      },
    }),

    pi.defineTool<typeof teamResolveBriefConflictSchema, undefined>({
      name: 'team_resolve_brief_conflict',
      label: 'team_resolve_brief_conflict',
      description: 'Lead-only: dismiss a specialist\'s brief-conflict flag with a written rationale (accountable record). Use this when the flag is a misunderstanding or an intentional deviation you are accepting. To reconcile by CHANGING the work instead, use team_request_revision, which also clears the flag. Independent of the specialist\'s current status.',
      parameters: teamResolveBriefConflictSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        ctx.resolveBriefConflict(input.name, input.resolution);
        return textResult(`Brief conflict flagged by "${input.name}" resolved.`);
      },
    }),

    pi.defineTool<typeof teamDismissReviewSchema, undefined>({
      name: 'team_dismiss_review',
      label: 'team_dismiss_review',
      description: 'Lead-only: approve past an unsatisfied required review by dismissing it with a written reason (at least 10 characters). Allowed only when the reviewer is final (cancelled, failed or completed) and its review is unsatisfied (it never reviewed the implementor\'s current revision, or approved it but has not read sections the implementor changed since), or when its current verdict is changes_requested. A live reviewer with an out-of-date sign-off must re-review instead. The dismissal is bound to the implementor\'s current revision, and the system puts it, with your reason, at the top of the team result.',
      parameters: teamDismissReviewSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        ctx.dismissReview(input.reviewer, input.implementor, input.reason);
        return textResult(`Review of "${input.implementor}" by "${input.reviewer}" dismissed. The dismissal and your reason head the team result.`);
      },
    }),

    pi.defineTool<typeof teamRecordVerificationSchema, undefined>({
      name: 'team_record_verification',
      label: 'team_record_verification',
      description:
        'Record a verification run in the shared `verification` ledger, and read back every entry recorded so far. ' +
        'Call it after each run your report relies on, full-suite or scoped; the tool classifies which it was and stamps the entry with a tree fingerprint it computes from git state, so you do not supply one. ' +
        'Before a run, read the `verification` section with team_read_scratchpad, which also returns `currentFingerprint`: a passing entry for the same command at that fingerprint already answers the question, so cite it instead of running again. ' +
        'Any edit changes the fingerprint, so an entry recorded before an edit never covers the tree after it.',
      parameters: teamRecordVerificationSchema,
      execute: async (_id, input) => {
        if (input.result === 'pass' && input.failures) {
          throw new TeamToolError('`failures` is only valid when `result` is "fail". A passing run has none. Drop the field, or record the run as "fail".');
        }
        const fingerprint = await computeTreeFingerprint(workspace);
        const scope = isFullSuiteCommand(input.command) ? 'full-suite' : 'scoped';
        const failures = input.failures ? ` | failures: ${input.failures}` : '';
        const entry =
          `- [${new Date().toISOString()}] ${ctx.agentName} | tree ${fingerprint} | ${scope} | ` +
          `\`${input.command}\` → ${input.result.toUpperCase()}${failures}`;
        const { version } = ctx.recordVerification(entry);
        return textResult(
          `Recorded (verification v${version}, tree ${fingerprint}).\n\nLedger:\n${renderLedgerTail(ctx.readVerificationLedger())}`,
        );
      },
    }),

    pi.defineTool<typeof teamSynthesizeResultSchema, undefined>({
      name: 'team_synthesize_result',
      label: 'team_synthesize_result',
      description: 'Submit the final team result. Lead-only. Never-dispatched (pending) specialists block synthesis. Spawn with team_spawn_specialist or cancel with team_cancel_specialist. Running specialists block synthesis. Wait for completion or cancel them. Unreviewed awaiting-review specialists block synthesis. Approve or revise them first. Standby specialists are auto-released, and one waiting for you after a rejected tool call is released as stopped. Failed specialists (runner crash) pass through. Read their scratchpad section if any and document the failure in your result. An implementor whose landed work has an unsatisfied required review blocks synthesis, a standby one included: send its reviewer back or dismiss the review with team_dismiss_review and a written reason, and every dismissal heads the result. Include: summary, files changed, decisions made, test results, remaining work.',
      parameters: teamSynthesizeResultSchema,
      execute: async (_id, input) => {
        if (ctx.role !== 'lead') {
          throw new TeamToolError('Only the lead agent can use this tool');
        }
        const pending = ctx.getPendingSpecialistNames();
        if (pending.length > 0) {
          throw new TeamToolError(
            `Cannot synthesize. These specialists were never dispatched: ${pending.join(', ')}. ` +
              `Either spawn them with team_spawn_specialist or remove them with team_cancel_specialist before synthesizing.`,
          );
        }
        const active = ctx.getActiveSpecialistNames();
        if (active.length > 0) {
          throw new TeamToolError(
            `Cannot synthesize while specialists are still active: ${active.join(', ')}. ` +
              `Wait for them to complete or cancel them with team_cancel_specialist.`,
          );
        }
        const unreviewed = ctx.getUnreviewedSpecialistNames();
        if (unreviewed.length > 0) {
          throw new TeamToolError(
            `Cannot synthesize. These specialists have not been reviewed: ${unreviewed.join(', ')}. ` +
              `Use team_approve_specialist (if work is satisfactory) or team_request_revision (if changes needed) for each.`,
          );
        }
        const recentlyCancelled = ctx.getRecentlyCancelledNames?.() ?? [];
        if (recentlyCancelled.length > 0) {
          throw new TeamToolError(
            `Cannot synthesize yet. Specialists were recently cancelled: ${recentlyCancelled.join(', ')}. ` +
              `Wait at least 30 seconds after cancelling a running specialist before synthesizing.`,
          );
        }
        const specialists = ctx.getAllAgents().filter((a) => a.role === 'specialist');
        const participated = specialists.some((a) =>
          a.status === 'completed'
          || a.status === 'awaiting-review'
          || ctx.scratchpad.getSectionsAuthoredBy(a.name).length > 0,
        );
        if (specialists.length > 0 && !participated) {
          throw new TeamToolError(
            `Cannot synthesize. No specialist contributed findings or reached review. ` +
              `Every dispatched specialist was cancelled before authoring a scratchpad section. ` +
              `Spawn fresh specialists with team_spawn_specialist or abort the team.`,
          );
        }
        const openConflicts = ctx.getOpenBriefConflicts();
        if (openConflicts.length > 0) {
          const list = openConflicts.map((c) => `${c.name} (${c.detail})`).join('; ');
          throw new TeamToolError(
            `Cannot synthesize. Unresolved brief conflicts: ${list}. ` +
              `Reconcile each via team_request_revision (fix the task/contract) or ` +
              `team_resolve_brief_conflict (dismiss with a written rationale) first.`,
          );
        }
        const unsatisfied = ctx.getUnsatisfiedReviews();
        if (unsatisfied.length > 0) {
          throw new TeamToolError(
            `Cannot synthesize. These implementors have unsatisfied required reviews: ${unsatisfied.join('; ')}.`,
          );
        }
        const synthesisGate = checkSynthesisReadGate(
          specialists.map((a) => a.name),
          ctx.scratchpad,
          ctx.agentName,
        );
        if (!synthesisGate.ok) {
          throw new TeamToolError(synthesisGate.error ?? 'Synthesis read gate failed');
        }
        ctx.synthesizeResult(input.result);
        return textResult('Team completed');
      },
    }),
  ];
  const registered = new Set(TEAM_AGENT_PI_TOOL_NAMES);
  const unlisted = tools.filter((tool) => !registered.has(tool.name)).map((tool) => tool.name);
  if (unlisted.length > 0) {
    throw new Error(`Team agent tool(s) ${unlisted.join(', ')} have no entry in TEAM_AGENT_ENTRIES, so no role would register them`);
  }
  return tools;
}

/**
 * The `team_*` tools this agent's role can call. The role guards in the execute bodies stay as defence
 * in depth, for any path that reaches a tool the builder did not hand out.
 */
export function buildTeamAgentPiTools(pi: PiCodingAgentModule, ctx: AgentMcpContext, workspace: TeamToolWorkspace): ToolDefinition[] {
  const allowed = new Set(teamAgentPiToolNames(ctx));
  return buildAllTeamAgentPiTools(pi, ctx, workspace).filter((tool) => allowed.has(tool.name));
}
