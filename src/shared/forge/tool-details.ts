// The persisted `details` of a GitHub or GitLab tool's result, which ForgeToolCard renders. Another version, a remote host or
// a session file may have written them, so every hop rebuilds them through parseForgeToolDetails. They carry no address: a
// row opens its page only through a ForgePageTarget, from which core builds the address.
import {
  TOOL_FORGE_COMMENT,
  TOOL_FORGE_ISSUE,
  TOOL_FORGE_ISSUES,
  TOOL_FORGE_JOB_ACTION,
  TOOL_FORGE_JOB_LOG,
  TOOL_FORGE_JOBS,
  TOOL_FORGE_MERGE_REQUEST,
  TOOL_FORGE_MERGE_REQUESTS,
  TOOL_FORGE_OPEN_MERGE_REQUEST,
  TOOL_FORGE_PIPELINES,
} from '../tool-names';
import type { ForgeKind } from './accounts';
import { CI_STATES, type CiState } from './ci';
import type { CiColor, CiLogLevel, CiLogSpan } from './ci-log';
import { isReferencePath } from './references';

/** The rows a list's details carry at most: the tools list at most this many. */
export const MAX_FORGE_DETAIL_ROWS = 50;
/** The labels an issue row carries at most. */
export const MAX_FORGE_DETAIL_LABELS = 10;
/** The jobs ForgeJobs' details carry at most; a longer list is cut and marked truncated. */
export const MAX_FORGE_DETAIL_JOBS = 200;
/** ForgeJobLog's details: rows (at most the tool's line bound), each row's code points and spans, and section names listed. */
export const FORGE_DETAIL_LOG = { rows: 200, rowChars: 1_000, rowSpans: 64, sections: 100 } as const;
/** The whole details as JSON, in UTF-8 bytes. */
export const MAX_FORGE_DETAILS_BYTES: number = 256 * 1024;
/** The code points of a write's posted text the details carry; at 4 UTF-8 bytes each it stays well inside MAX_FORGE_DETAILS_BYTES. */
export const MAX_FORGE_DETAIL_POSTED_CHARS = 10_000;

// Code-point bounds; each must equal the cleanLine bound the result's text uses for the field (core/forge/tools/run.ts).
export const FORGE_DETAIL_CHARS = { title: 255, author: 80, branch: 255, label: 80, name: 120, ref: 120, stage: 80, section: 120, filter: 200 } as const;
const MAX_SERVER_ID_CHARS = 2048;

/** A forge id or number (a merge request's, a pipeline's, a job's): a safe integer of at least 1. */
export const isPositiveSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** The server and repository a card's rows belong to; the card names the server by its id. */
export interface ForgeCardTarget {
  readonly serverId: string;
  readonly kind: ForgeKind;
  readonly repoPath: string;
}

export type ForgeChangeState = 'open' | 'closed' | 'merged' | 'other';
export type ForgeIssueState = 'open' | 'closed' | 'other';
/** The state filter ForgeMergeRequests was called with. */
export type ForgeChangeListState = 'open' | 'closed' | 'merged' | 'all';
/** The state filter ForgeIssues was called with. */
export type ForgeIssueListState = 'open' | 'closed' | 'all';

/** A merge request (GitHub: pull request). */
export interface ForgeChangeRow {
  readonly number: number;
  readonly title: string;
  readonly state: ForgeChangeState;
  readonly draft: boolean;
  readonly author: string;
  /** A single merge request's only: a list's rows carry no branches. */
  readonly sourceBranch?: string;
  readonly targetBranch?: string;
}

export interface ForgeIssueRow {
  readonly number: number;
  readonly title: string;
  readonly state: ForgeIssueState;
  readonly author: string;
  /** A single issue's first MAX_FORGE_DETAIL_LABELS labels, absent when it has none; a list's rows carry no labels. */
  readonly labels?: readonly string[];
}

/** A GitLab pipeline or a GitHub workflow run; its state is core's mapping of the server's status. */
export interface ForgePipelineRow {
  /** GitLab's pipeline id, GitHub's run id: what ForgeJobs and a 'pipeline' page take. */
  readonly id: number;
  /** GitLab's iid, GitHub's run number. */
  readonly number?: number;
  readonly state: CiState;
  readonly ref?: string;
  /** The commit's first 7 hex digits, lowercase. */
  readonly sha?: string;
  readonly name?: string;
  /** GitLab: from its GraphQL read, absent when that read failed; GitHub: a completed run's, from its stamps. */
  readonly durationSeconds?: number;
}

export interface ForgeJobRow {
  readonly id: number;
  readonly name: string;
  readonly stage?: string;
  readonly state: CiState;
  readonly durationSeconds?: number;
  /** The job's pipeline (GitHub: its run), which a GitHub job's 'job' page needs; absent in ForgeJobs, which names it once. */
  readonly pipelineId?: number;
}

/** One shown row of a job log, styled as the log viewer styles it. */
export interface ForgeLogRow {
  readonly spans: readonly CiLogSpan[];
  readonly level?: CiLogLevel;
}

type ForgeDetailsBody =
  | { readonly tool: typeof TOOL_FORGE_MERGE_REQUEST; readonly change: ForgeChangeRow }
  | { readonly tool: typeof TOOL_FORGE_MERGE_REQUESTS; readonly state: ForgeChangeListState; readonly changes: readonly ForgeChangeRow[] }
  | { readonly tool: typeof TOOL_FORGE_ISSUE; readonly issue: ForgeIssueRow }
  | { readonly tool: typeof TOOL_FORGE_ISSUES; readonly state: ForgeIssueListState; readonly issues: readonly ForgeIssueRow[] }
  // body: the text the server got, cut to MAX_FORGE_DETAIL_POSTED_CHARS; absent when blank
  | { readonly tool: typeof TOOL_FORGE_COMMENT; readonly on: 'mergeRequest' | 'issue'; readonly number: number; readonly body?: string }
  | { readonly tool: typeof TOOL_FORGE_OPEN_MERGE_REQUEST; readonly change: ForgeChangeRow; readonly body?: string }
  // ref: the branch the list was asked for
  | { readonly tool: typeof TOOL_FORGE_PIPELINES; readonly ref?: string; readonly pipelines: readonly ForgePipelineRow[] }
  // truncated: the server listed more than core read, or more than MAX_FORGE_DETAIL_JOBS
  | { readonly tool: typeof TOOL_FORGE_JOBS; readonly pipelineId: number; readonly jobs: readonly ForgeJobRow[]; readonly truncated: boolean }
  | {
      readonly tool: typeof TOOL_FORGE_JOB_LOG;
      readonly job: ForgeJobRow;
      /** The lines the result's text shows, of total lines (in the sections asked for). */
      readonly shown: number;
      readonly total: number;
      readonly sections: readonly string[];
      /** The section filter the call gave. */
      readonly section?: string;
      /** The last shown rows that fit the details' bound: at most shown. */
      readonly rows: readonly ForgeLogRow[];
      /** GitHub publishes a running job's log only once it completes: no rows. */
      readonly unpublished?: true;
      /** The log was longer than core reads (MAX_JOB_LOG_BYTES): total counts its tail's lines. */
      readonly partial?: true;
    }
  // job: the job as it is now (a retry's new attempt); rerunPending: GitHub does not list the rerun's attempt yet
  | { readonly tool: typeof TOOL_FORGE_JOB_ACTION; readonly jobId: number; readonly action: 'retry' | 'cancel'; readonly job?: ForgeJobRow; readonly rerunPending?: true };

export type ForgeToolDetails = { readonly v: 1; readonly target: ForgeCardTarget } & ForgeDetailsBody;

/**
 * A page a card's row opens: core builds its address from the server's web URL, the checked path and the id. pipelineId is
 * a 'job' page's run, GitHub's job page needing it.
 */
export interface ForgePageTarget {
  readonly serverId: string;
  readonly repoPath: string;
  readonly page: 'mergeRequest' | 'issue' | 'pipeline' | 'job';
  readonly id: number;
  readonly pipelineId?: number;
}

/** How an open ended: opened (on the server, or a job's log tab), or this computer holds no server with an account by that id. */
export type ForgePageOpen = 'opened' | 'unknownServer';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// What cleanLine leaves out of every field: control and format characters, variation selectors, line separators, any newline
const HIDDEN_OR_BREAK = /[\p{Cc}\p{Cf}\p{Variation_Selector}\u2028\u2029]/u;
// A server id as core's server URL rules make one (core/forge/server-url.ts): a lowercase host, an optional port and path, no scheme
const SERVER_ID = /^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*$/;
const BROKEN_TAG = '<\u200d';
// What cleanText leaves out of a posted text: the same, but a tab or newline stays
const HIDDEN_IN_TEXT = /(?![\t\n])[\p{Cc}\p{Cf}\p{Variation_Selector}\u2028\u2029]/u;

/** A write's posted text: at most MAX_FORGE_DETAIL_POSTED_CHARS code points, no hidden character but tab and newline. */
function postedText(value: unknown): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || HIDDEN_IN_TEXT.test(value) || value.length > 2 * MAX_FORGE_DETAIL_POSTED_CHARS) return { ok: false };
  return value.length <= MAX_FORGE_DETAIL_POSTED_CHARS || [...value].length <= MAX_FORGE_DETAIL_POSTED_CHARS ? { ok: true, value } : { ok: false };
}

function line(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  // core breaks a fence or memory tag in server text as `<` U+200D, which counts toward no bound
  const plain = value.replaceAll(BROKEN_TAG, '<');
  if (HIDDEN_OR_BREAK.test(plain)) return undefined;
  // a code point is one or two code units
  if (plain.length > 2 * max) return undefined;
  return plain.length <= max || [...plain].length <= max ? value : undefined;
}

/** An optional field: absent stays absent, a present value must pass. */
function optionalLine(value: unknown, max: number): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true };
  const checked = line(value, max);
  return checked === undefined ? { ok: false } : { ok: true, value: checked };
}

const serverId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= MAX_SERVER_ID_CHARS && SERVER_ID.test(value) ? value : undefined;

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return (values as readonly unknown[]).includes(value) ? (value as T) : undefined;
}

function targetOf(raw: unknown): ForgeCardTarget | undefined {
  if (!isRecord(raw)) return undefined;
  const id = serverId(raw['serverId']);
  const kind = oneOf<ForgeKind>(raw['kind'], ['github', 'gitlab']);
  const repoPath = raw['repoPath'];
  if (id === undefined || kind === undefined || typeof repoPath !== 'string' || !isReferencePath(repoPath, kind)) return undefined;
  return { serverId: id, kind, repoPath };
}

/** withBranches: a single merge request's row; a list's drops them. */
function changeOf(raw: unknown, withBranches: boolean): ForgeChangeRow | undefined {
  if (!isRecord(raw)) return undefined;
  const title = line(raw['title'], FORGE_DETAIL_CHARS.title);
  const state = oneOf<ForgeChangeState>(raw['state'], ['open', 'closed', 'merged', 'other']);
  const author = line(raw['author'], FORGE_DETAIL_CHARS.author);
  const sourceBranch = optionalLine(withBranches ? raw['sourceBranch'] : undefined, FORGE_DETAIL_CHARS.branch);
  const targetBranch = optionalLine(withBranches ? raw['targetBranch'] : undefined, FORGE_DETAIL_CHARS.branch);
  if (!isPositiveSafeInteger(raw['number']) || title === undefined || state === undefined || typeof raw['draft'] !== 'boolean' || author === undefined
    || !sourceBranch.ok || !targetBranch.ok) return undefined;
  return {
    number: raw['number'],
    title,
    state,
    draft: raw['draft'],
    author,
    ...(sourceBranch.value !== undefined ? { sourceBranch: sourceBranch.value } : {}),
    ...(targetBranch.value !== undefined ? { targetBranch: targetBranch.value } : {}),
  };
}

/** withLabels: a single issue's row; a list's drops them. */
function issueOf(raw: unknown, withLabels: boolean): ForgeIssueRow | undefined {
  if (!isRecord(raw)) return undefined;
  const title = line(raw['title'], FORGE_DETAIL_CHARS.title);
  const state = oneOf<ForgeIssueState>(raw['state'], ['open', 'closed', 'other']);
  const author = line(raw['author'], FORGE_DETAIL_CHARS.author);
  const rawLabels = withLabels ? raw['labels'] : undefined;
  const labels = rawLabels === undefined ? undefined : listOf(rawLabels, MAX_FORGE_DETAIL_LABELS, (label) => line(label, FORGE_DETAIL_CHARS.label));
  if (!isPositiveSafeInteger(raw['number']) || title === undefined || state === undefined || author === undefined || (rawLabels !== undefined && labels === undefined)) return undefined;
  return { number: raw['number'], title, state, author, ...(labels !== undefined ? { labels } : {}) };
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const SHORT_SHA = /^[0-9a-f]{7}$/;
const isShortSha = (value: unknown): value is string => typeof value === 'string' && SHORT_SHA.test(value);

/** An optional field of another type: absent stays absent, a present value must pass check. */
function optional<T>(value: unknown, check: (value: unknown) => value is T): { readonly ok: boolean; readonly value?: T } {
  if (value === undefined) return { ok: true };
  return check(value) ? { ok: true, value } : { ok: false };
}

function pipelineRowOf(raw: unknown): ForgePipelineRow | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const number = optional(raw['number'], isPositiveSafeInteger);
  const state = oneOf<CiState>(raw['state'], CI_STATES);
  const ref = optionalLine(raw['ref'], FORGE_DETAIL_CHARS.ref);
  const sha = optional(raw['sha'], isShortSha);
  const name = optionalLine(raw['name'], FORGE_DETAIL_CHARS.name);
  const duration = optional(raw['durationSeconds'], isCount);
  if (!isPositiveSafeInteger(id) || !number.ok || state === undefined || !ref.ok || !sha.ok || !name.ok || !duration.ok) return undefined;
  return {
    id,
    ...(number.value !== undefined ? { number: number.value } : {}),
    state,
    ...(ref.value !== undefined ? { ref: ref.value } : {}),
    ...(sha.value !== undefined ? { sha: sha.value } : {}),
    ...(name.value !== undefined ? { name: name.value } : {}),
    ...(duration.value !== undefined ? { durationSeconds: duration.value } : {}),
  };
}

function jobRowOf(raw: unknown): ForgeJobRow | undefined {
  if (!isRecord(raw)) return undefined;
  const id = raw['id'];
  const name = line(raw['name'], FORGE_DETAIL_CHARS.name);
  const stage = optionalLine(raw['stage'], FORGE_DETAIL_CHARS.stage);
  const state = oneOf<CiState>(raw['state'], CI_STATES);
  const duration = optional(raw['durationSeconds'], isCount);
  const pipelineId = optional(raw['pipelineId'], isPositiveSafeInteger);
  if (!isPositiveSafeInteger(id) || name === undefined || !stage.ok || state === undefined || !duration.ok || !pipelineId.ok) return undefined;
  return {
    id,
    name,
    ...(stage.value !== undefined ? { stage: stage.value } : {}),
    state,
    ...(duration.value !== undefined ? { durationSeconds: duration.value } : {}),
    ...(pipelineId.value !== undefined ? { pipelineId: pipelineId.value } : {}),
  };
}

const isByte = (value: unknown, max = 255): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

// CiLogParser's colours: one of the 16 palette entries, or an RGB triple
function colorOf(raw: unknown): CiColor | undefined {
  if (!isRecord(raw)) return undefined;
  const { palette, rgb } = raw;
  if (isByte(palette, 15)) return { palette };
  if (!Array.isArray(rgb) || rgb.length !== 3) return undefined;
  const [r, g, b] = rgb as unknown[];
  return isByte(r) && isByte(g) && isByte(b) ? { rgb: [r, g, b] } : undefined;
}

const STYLE_FLAGS = ['bold', 'dim', 'italic', 'underline', 'inverse'] as const;
const LOG_LEVELS: readonly CiLogLevel[] = ['error', 'warning', 'notice'];

function spanOf(raw: unknown): { readonly span: CiLogSpan; readonly points: number } | undefined {
  if (!isRecord(raw)) return undefined;
  const text = line(raw['text'], FORGE_DETAIL_LOG.rowChars);
  if (text === undefined) return undefined;
  const span: { -readonly [K in keyof CiLogSpan]: CiLogSpan[K] } = { text };
  for (const key of ['fg', 'bg'] as const) {
    if (raw[key] === undefined) continue;
    const color = colorOf(raw[key]);
    if (color === undefined) return undefined;
    span[key] = color;
  }
  for (const flag of STYLE_FLAGS) {
    if (raw[flag] === undefined) continue;
    if (raw[flag] !== true) return undefined;
    span[flag] = true;
  }
  return { span, points: [...text.replaceAll(BROKEN_TAG, '<')].length };
}

function logRowOf(raw: unknown): ForgeLogRow | undefined {
  if (!isRecord(raw)) return undefined;
  const spans = listOf(raw['spans'], FORGE_DETAIL_LOG.rowSpans, spanOf);
  const level = optional(raw['level'], (value): value is CiLogLevel => oneOf(value, LOG_LEVELS) !== undefined);
  if (!spans || !level.ok || spans.reduce((sum, item) => sum + item.points, 0) > FORGE_DETAIL_LOG.rowChars) return undefined;
  return { spans: spans.map((item) => item.span), ...(level.value !== undefined ? { level: level.value } : {}) };
}

const isTrue = (value: unknown): value is true => value === true;

/** Every item parsed, or undefined when the list is too long or any item fails. */
function listOf<T>(raw: unknown, max: number, item: (value: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const items: T[] = [];
  for (const value of raw) {
    const parsed = item(value);
    if (parsed === undefined) return undefined;
    items.push(parsed);
  }
  return items;
}

function bodyOf(tool: unknown, raw: Record<string, unknown>): ForgeDetailsBody | undefined {
  switch (tool) {
    case TOOL_FORGE_MERGE_REQUEST: {
      const change = changeOf(raw['change'], true);
      return change ? { tool, change } : undefined;
    }
    case TOOL_FORGE_OPEN_MERGE_REQUEST: {
      const change = changeOf(raw['change'], true);
      const body = postedText(raw['body']);
      return change && body.ok ? { tool, change, ...(body.value !== undefined ? { body: body.value } : {}) } : undefined;
    }
    case TOOL_FORGE_MERGE_REQUESTS: {
      const state = oneOf<ForgeChangeListState>(raw['state'], ['open', 'closed', 'merged', 'all']);
      const changes = listOf(raw['changes'], MAX_FORGE_DETAIL_ROWS, (change) => changeOf(change, false));
      return state && changes ? { tool, state, changes } : undefined;
    }
    case TOOL_FORGE_ISSUE: {
      const issue = issueOf(raw['issue'], true);
      return issue ? { tool, issue } : undefined;
    }
    case TOOL_FORGE_ISSUES: {
      const state = oneOf<ForgeIssueListState>(raw['state'], ['open', 'closed', 'all']);
      const issues = listOf(raw['issues'], MAX_FORGE_DETAIL_ROWS, (issue) => issueOf(issue, false));
      return state && issues ? { tool, state, issues } : undefined;
    }
    case TOOL_FORGE_COMMENT: {
      const on = oneOf<'mergeRequest' | 'issue'>(raw['on'], ['mergeRequest', 'issue']);
      const { number } = raw;
      const body = postedText(raw['body']);
      return on && isPositiveSafeInteger(number) && body.ok ? { tool, on, number, ...(body.value !== undefined ? { body: body.value } : {}) } : undefined;
    }
    case TOOL_FORGE_PIPELINES: {
      const ref = optionalLine(raw['ref'], FORGE_DETAIL_CHARS.branch);
      const pipelines = listOf(raw['pipelines'], MAX_FORGE_DETAIL_ROWS, pipelineRowOf);
      return ref.ok && pipelines ? { tool, ...(ref.value !== undefined ? { ref: ref.value } : {}), pipelines } : undefined;
    }
    case TOOL_FORGE_JOBS: {
      const { pipelineId, truncated } = raw;
      const jobs = listOf(raw['jobs'], MAX_FORGE_DETAIL_JOBS, jobRowOf);
      return isPositiveSafeInteger(pipelineId) && jobs && typeof truncated === 'boolean' ? { tool, pipelineId, jobs, truncated } : undefined;
    }
    case TOOL_FORGE_JOB_LOG: {
      const { shown, total } = raw;
      const job = jobRowOf(raw['job']);
      const sections = listOf(raw['sections'], FORGE_DETAIL_LOG.sections, (name) => line(name, FORGE_DETAIL_CHARS.section));
      const section = optionalLine(raw['section'], FORGE_DETAIL_CHARS.filter);
      const rows = listOf(raw['rows'], FORGE_DETAIL_LOG.rows, logRowOf);
      const unpublished = optional(raw['unpublished'], isTrue);
      const partial = optional(raw['partial'], isTrue);
      if (!job || !sections || !section.ok || !rows || !isCount(shown) || !isCount(total) || shown > total || rows.length > shown || !unpublished.ok || !partial.ok) return undefined;
      return {
        tool,
        job,
        shown,
        total,
        sections,
        ...(section.value !== undefined ? { section: section.value } : {}),
        rows,
        ...(unpublished.value ? { unpublished: true as const } : {}),
        ...(partial.value ? { partial: true as const } : {}),
      };
    }
    case TOOL_FORGE_JOB_ACTION: {
      const { jobId } = raw;
      const action = oneOf<'retry' | 'cancel'>(raw['action'], ['retry', 'cancel']);
      const job = raw['job'] === undefined ? undefined : jobRowOf(raw['job']);
      const rerunPending = optional(raw['rerunPending'], isTrue);
      if (!isPositiveSafeInteger(jobId) || action === undefined || (raw['job'] !== undefined && job === undefined) || !rerunPending.ok) return undefined;
      return { tool, jobId, action, ...(job !== undefined ? { job } : {}), ...(rerunPending.value ? { rerunPending: true as const } : {}) };
    }
    default:
      return undefined;
  }
}

/**
 * A forge result's details rebuilt field by field, unknown keys dropped; undefined for an unknown version or tool, any field
 * out of shape or over its bound, or a whole over MAX_FORGE_DETAILS_BYTES.
 */
export function parseForgeToolDetails(raw: unknown): ForgeToolDetails | undefined {
  if (!isRecord(raw) || raw['v'] !== 1) return undefined;
  const target = targetOf(raw['target']);
  const body = target ? bodyOf(raw['tool'], raw) : undefined;
  if (!target || !body) return undefined;
  const details = { v: 1, target, ...body } as ForgeToolDetails;
  return new TextEncoder().encode(JSON.stringify(details)).byteLength <= MAX_FORGE_DETAILS_BYTES ? details : undefined;
}

/** A row's page as a renderer sends it, rebuilt; undefined unless every field has its shape. */
export function parseForgePageTarget(raw: unknown): ForgePageTarget | undefined {
  if (!isRecord(raw)) return undefined;
  const id = serverId(raw['serverId']);
  const { repoPath } = raw;
  const page = oneOf<ForgePageTarget['page']>(raw['page'], ['mergeRequest', 'issue', 'pipeline', 'job']);
  const pipelineId = optional(raw['pipelineId'], isPositiveSafeInteger);
  if (id === undefined || typeof repoPath !== 'string' || !isReferencePath(repoPath) || page === undefined || !isPositiveSafeInteger(raw['id'])
    || !pipelineId.ok || (pipelineId.value !== undefined && page !== 'job')) return undefined;
  return { serverId: id, repoPath, page, id: raw['id'], ...(pipelineId.value !== undefined ? { pipelineId: pipelineId.value } : {}) };
}
