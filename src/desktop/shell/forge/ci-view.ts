import { TriangleAlert } from 'lucide-vue-next';
import type { CiJobView, CiPipelineView, CiStatusView } from '@shared/forge/ci';
import { ciLook, ciStateWord, type CiLook } from '@/components/forge/ci-look';

type Translate = (key: string, values?: Record<string, unknown>) => string;

const ALLOWED_FAILURE: CiLook = { icon: TriangleAlert, tone: 'text-(--d-warning-text)', spin: false };

/** A job's look: a failure its pipeline allows is a warning. */
export const ciJobLook = (job: Pick<CiJobView, 'state' | 'allowedFailure'>): CiLook => (job.allowedFailure === true ? ALLOWED_FAILURE : ciLook(job.state));

/** A job's state in words, an allowed failure said as one. */
export const ciJobStateWord = (job: Pick<CiJobView, 'state' | 'allowedFailure'>, t: (key: string) => string): string =>
  (job.allowedFailure === true ? t('forge.ci.job.allowedFailure') : ciStateWord(job.state, t));

/** What a pipeline is called: GitLab's "Pipeline #n"; on GitHub, the commit's "Checks". */
export const ciPipelineName = (pipeline: Pick<CiPipelineView, 'kind' | 'number'>, t: Translate): string =>
  (pipeline.kind === 'github' ? t('forge.ci.checks.name') : t('forge.ci.pipeline.name', { n: pipeline.number }));

/** A stage's heading: checks of other apps that name no stage show under "Other checks". */
export const ciStageName = (stage: string, t: (key: string) => string): string => (stage === '' ? t('forge.ci.stage.other') : stage);

/** The pipeline's commit, short, when it is not HEAD's: HEAD has no pipeline yet, as an unpushed commit has none. */
export function ciOtherCommit(status: Extract<CiStatusView, { status: 'ready' }>): string | undefined {
  const { head, pipeline } = status;
  return head !== undefined && pipeline.sha !== undefined && pipeline.sha !== head ? pipeline.sha.slice(0, 7) : undefined;
}

/**
 * Each job's key by its id: kind, stage and name, which a GitLab retry keeps under its new id; a job whose key another job
 * of the list shares (GitHub allows two jobs of one name) keys by its id.
 */
export function ciJobKeys(jobs: readonly Pick<CiJobView, 'id' | 'kind' | 'stage' | 'name'>[]): Map<number, string> {
  const named = jobs.map((job) => JSON.stringify([job.kind, job.stage, job.name]));
  const seen = new Map<string, number>();
  for (const key of named) seen.set(key, (seen.get(key) ?? 0) + 1);
  return new Map(jobs.map((job, at) => [job.id, seen.get(named[at]!) === 1 ? named[at]! : `id:${job.id}`]));
}

/** Jobs grouped by stage in the order the pipeline lists them (stage order, then job order). */
export function jobsByStage<T extends { readonly stage: string }>(jobs: readonly T[]): { readonly stage: string; readonly jobs: readonly T[] }[] {
  const groups: { stage: string; jobs: T[] }[] = [];
  for (const job of jobs) {
    const last = groups.at(-1);
    if (last?.stage === job.stage) last.jobs.push(job);
    else groups.push({ stage: job.stage, jobs: [job] });
  }
  return groups;
}
