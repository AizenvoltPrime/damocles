import { describe, expect, it } from 'vitest';
import type { CiJobView, CiPipelineView } from '../../../../shared/forge/ci';
import { MAX_CI_ATTACHMENT_CHARS, MAX_CI_ATTACHMENT_LINES } from '../../../../shared/types/chat-attachment';
import { jobLogAttachment, pipelineAttachment, plainJobLog, type HeldJobLog } from '../ci-attachment';

const view = (text: string, truncated = false): HeldJobLog => ({
  status: 'ready',
  job: { id: 1, name: 'unit', stage: 'test', state: 'failed', kind: 'job', canRetry: true, canCancel: false, hasLog: true },
  pipeline: { id: 7, number: 42 },
  serverName: 'gitlab.com',
  kind: 'gitlab',
  reset: true,
  text,
  truncated,
  live: false,
});

const job = (name: string, state: CiJobView['state'] = 'passed'): CiJobView => ({ id: 1, name, stage: 'test', state, kind: 'job', canRetry: false, canCancel: false, hasLog: true });
const pipeline = (jobs: readonly CiJobView[], truncated?: boolean): CiPipelineView => ({
  serverId: 'gitlab.com', serverName: 'gitlab.com', kind: 'gitlab', id: 7, number: 42, state: 'failed', ref: 'main',
  jobsDone: jobs.length, jobsTotal: jobs.length, failedCount: 0, canRetry: false, canCancel: false, jobs,
  ...(truncated !== undefined ? { truncated } : {}),
});

describe('a job log attachment', () => {
  it('keeps the last MAX_CI_ATTACHMENT_LINES lines and counts the rest as omitted', async () => {
    const lines = Array.from({ length: MAX_CI_ATTACHMENT_LINES + 500 }, (_, at) => `line ${at + 1}`);
    const attachment = await jobLogAttachment(view(lines.join('\n')), undefined);
    expect(attachment.omittedLines).toBe(500);
    expect(attachment.omittedAtLeast).toBeUndefined();
    expect(attachment.text.split('\n')).toEqual(lines.slice(500));
    expect(attachment.url).toBeUndefined();
  });

  it('keeps its end within MAX_CI_ATTACHMENT_CHARS, a single long last line cut to its end', async () => {
    const wide = Array.from({ length: 100 }, (_, at) => `${at}`.padEnd(1000, 'x'));
    const kept = await jobLogAttachment(view(wide.join('\n')), undefined);
    expect(kept.text.length).toBeLessThanOrEqual(MAX_CI_ATTACHMENT_CHARS);
    expect(kept.text.endsWith(wide.at(-1)!)).toBe(true);
    expect(kept.omittedLines + kept.text.split('\n').length).toBe(100);
    const one = await jobLogAttachment(view('y'.repeat(MAX_CI_ATTACHMENT_CHARS + 10)), undefined);
    expect(one.text.length).toBeLessThanOrEqual(MAX_CI_ATTACHMENT_CHARS);
    expect(/^y+$/.test(one.text)).toBe(true);
    expect(one.omittedLines).toBe(0);
  });

  it('escapes a bidi character the log leaves, so the model reads what the tab shows', async () => {
    expect((await jobLogAttachment(view('ok \u202egnp.exe'), undefined)).text).toBe('ok \\u{202E}gnp.exe');
  });

  it('cuts a long last line between escapes, never inside one', async () => {
    // escaped, the line is 8000 nine-unit escapes, so its last MAX_CI_ATTACHMENT_CHARS would start inside one
    const kept = await jobLogAttachment(view('\u{E0041}'.repeat(8000)), undefined);
    expect(kept.text.length).toBeLessThanOrEqual(MAX_CI_ATTACHMENT_CHARS);
    expect(kept.text).toMatch(/^(?:\\u\{E0041\})+$/);
  });

  it('marks the omitted count a floor when the log main holds was already cut', async () => {
    const lines = Array.from({ length: MAX_CI_ATTACHMENT_LINES + 3 }, (_, at) => `line ${at + 1}`);
    const cut = await jobLogAttachment(view(lines.join('\n'), true), undefined);
    expect(cut.omittedLines).toBe(3);
    expect(cut.omittedAtLeast).toBe(true);
    const whole = await jobLogAttachment(view('one\ntwo', true), undefined);
    expect(whole.omittedLines).toBe(0);
    expect(whole.omittedAtLeast).toBe(true);
  });

  // a timer queued before the read runs before it ends: main's event loop is not held for the whole parse
  it('reads a long log for Copy log and Add to Chat in slices that let main\'s event loop run between them', async () => {
    const long = view(Array.from({ length: 200_000 }, (_, at) => `line ${at + 1}`).join('\n'));
    for (const read of [() => plainJobLog(long), () => jobLogAttachment(long, undefined)]) {
      let ranBetween = false;
      setImmediate(() => { ranBetween = true; });
      const reading = read();
      expect(ranBetween).toBe(false);
      await reading;
      expect(ranBetween).toBe(true);
    }
    expect((await plainJobLog(long)).split('\n').at(-1)).toBe('line 200000');
  });
});

describe('a pipeline attachment', () => {
  it('lists one line per job with its stage and state, and an allowed failure as such', () => {
    const attachment = pipelineAttachment(pipeline([job('unit'), { ...job('lint', 'failed'), allowedFailure: true }]), 'https://gitlab.com/g/p/-/pipelines/7');
    expect(attachment).toMatchObject({ kind: 'ci', provider: 'gitlab', serverName: 'gitlab.com', pipelineNumber: 42, state: 'failed', ref: 'main', url: 'https://gitlab.com/g/p/-/pipelines/7', omittedLines: 0 });
    expect(attachment.text).toBe('test / unit: passed\ntest / lint: failed (allowed to fail)');
  });

  it('says the server lists more jobs than Damocles read when the list is cut', () => {
    const attachment = pipelineAttachment(pipeline([job('unit')], true), undefined);
    expect(attachment.text.split('\n')).toEqual(['test / unit: passed', '[The server lists more jobs than Damocles reads; the others are not listed.]']);
  });

  it('keeps the end of a job list past MAX_CI_ATTACHMENT_CHARS within the bound and counts the jobs it left out', () => {
    const jobs = Array.from({ length: 400 }, (_, at) => job(`${at}`.padEnd(300, 'j')));
    const attachment = pipelineAttachment(pipeline(jobs), undefined);
    expect(attachment.text.length).toBeLessThanOrEqual(MAX_CI_ATTACHMENT_CHARS);
    const kept = attachment.text.split('\n');
    expect(attachment.omittedLines + kept.length).toBe(400);
    expect(attachment.omittedLines).toBeGreaterThan(0);
    expect(kept.at(-1)).toBe(`test / ${'399'.padEnd(300, 'j')}: passed`);
  });

  it('holds empty text for a pipeline with no jobs', () => {
    const attachment = pipelineAttachment(pipeline([]), undefined);
    expect(attachment.text).toBe('');
    expect(attachment.omittedLines).toBe(0);
  });
});
