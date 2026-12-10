// Add to Chat of the CI job list and a job log tab's Copy log and Add to Chat (docs/invariants.md "Terminal output reaches a
// prompt only as a framed attachment block"): main builds the attachment from its own core's CI view, every server text escaped
// and the log's end kept within the bounds.
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { CiJobView, CiPipelineView, JobLogView } from '../../../shared/forge/ci';
import { ciLogLines } from '../../../shared/forge/ci-log';
import { MAX_CI_ATTACHMENT_CHARS, MAX_CI_ATTACHMENT_LINES, MAX_CI_LABEL_CHARS, type CiAttachmentInput } from '../../../shared/types/chat-attachment';
import { boundedVisible, tailOfShown, visibleText } from '../../../shared/visible-text';

/** A job log tab's view once it read the log, with the whole text main holds. */
export type HeldJobLog = Extract<JobLogView, { status: 'ready' }>;

// Characters of a held log parsed between two turns of main's event loop.
const PARSE_SLICE = 256 * 1024;

/** The last lines within MAX_CI_ATTACHMENT_LINES and _CHARS; a last line alone past the bound keeps its end. */
function keepEnd(lines: readonly string[], dropped: number): { readonly text: string; readonly omittedLines: number } {
  const kept: string[] = [];
  let chars = 0;
  for (let at = lines.length - 1; at >= 0 && kept.length < MAX_CI_ATTACHMENT_LINES; at--) {
    const line = lines[at]!;
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (chars + cost > MAX_CI_ATTACHMENT_CHARS) {
      if (kept.length === 0) kept.push(tailOfShown(line, MAX_CI_ATTACHMENT_CHARS));
      break;
    }
    kept.push(line);
    chars += cost;
  }
  return { text: kept.reverse().join('\n'), omittedLines: dropped + lines.length - kept.length };
}

const label = (text: string): string => boundedVisible(text, MAX_CI_LABEL_CHARS);

function jobLine(job: CiJobView): string {
  const name = job.stage === '' ? job.name : `${job.stage} / ${job.name}`;
  return visibleText(`${name}: ${job.state}${job.allowedFailure ? ' (allowed to fail)' : ''}`);
}

/** The pipeline the job list shows, one line per job, with its page when main could build one. */
export function pipelineAttachment(pipeline: CiPipelineView, url: string | undefined): CiAttachmentInput {
  const lines = pipeline.jobs.map(jobLine);
  if (pipeline.truncated) lines.push('[The server lists more jobs than Damocles reads; the others are not listed.]');
  return {
    kind: 'ci',
    provider: pipeline.kind,
    serverName: label(pipeline.serverName),
    pipelineNumber: pipeline.number,
    state: pipeline.state,
    ...(pipeline.ref !== undefined ? { ref: label(pipeline.ref) } : {}),
    ...(pipeline.sha !== undefined ? { sha: label(pipeline.sha) } : {}),
    ...(url !== undefined ? { url } : {}),
    ...keepEnd(lines, 0),
  };
}

/**
 * Each row of a log as plain text, as its tab reads it: escape sequences gone, carriage-return overwrites applied. The held log
 * can reach MAX_JOB_LOG_BYTES, so it is parsed a slice at a time with main's event loop free between slices.
 */
async function logRows(view: HeldJobLog, onRow: (text: string) => void): Promise<void> {
  const parser = ciLogLines(view.kind, (line) => onRow(line.text));
  for (let at = 0; at < view.text.length; at += PARSE_SLICE) {
    if (at > 0) await nextTurn();
    parser.push(view.text.slice(at, at + PARSE_SLICE));
  }
  parser.end();
}

/** Copy log: the whole log main holds as plain text. */
export async function plainJobLog(view: HeldJobLog): Promise<string> {
  const rows: string[] = [];
  await logRows(view, (text) => rows.push(text));
  return rows.join('\n');
}

/** A job log tab's job with the end of its log, read through a ring of the lines the bound keeps. */
export async function jobLogAttachment(view: HeldJobLog, url: string | undefined): Promise<CiAttachmentInput> {
  const ring: string[] = [];
  let total = 0;
  await logRows(view, (text) => {
    ring[total % MAX_CI_ATTACHMENT_LINES] = text;
    total++;
  });
  const shown = Math.min(total, MAX_CI_ATTACHMENT_LINES);
  const lines = Array.from({ length: shown }, (_, at) => visibleText(ring[(total - shown + at) % MAX_CI_ATTACHMENT_LINES]!));
  return {
    kind: 'ci',
    provider: view.kind,
    serverName: label(view.serverName),
    pipelineNumber: view.pipeline.number,
    job: label(view.job.name),
    state: view.job.state,
    ...(view.pipeline.ref !== undefined ? { ref: label(view.pipeline.ref) } : {}),
    ...(url !== undefined ? { url } : {}),
    ...keepEnd(lines, total - shown),
    ...(view.truncated ? { omittedAtLeast: true as const } : {}),
  };
}
