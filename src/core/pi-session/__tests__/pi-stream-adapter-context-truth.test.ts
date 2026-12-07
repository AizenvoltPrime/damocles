import { describe, it, expect, vi } from 'vitest';
import { log } from '../../logger';
import { PiStreamAdapter } from '../pi-stream-adapter';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { NOTICE_DEFAULTS, type ModelInfo, type NoticeSettings } from '../../../shared/types/settings';
import { englishText } from '../../../shared/localized-text';

vi.mock('../../logger', () => ({ log: vi.fn() }));

const USER_ENTRY = { type: 'message', id: 'u-entry', parentId: null, timestamp: '', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };

/**
 * A session stub carrying the seams the compaction and message_end handlers read. `branch` is what pi
 * has persisted when `message_end` fires, which never includes the message being ended.
 */
function fakeSession(events: unknown[], branch: unknown[] = [USER_ENTRY]) {
  let listener: ((e: unknown) => void) | undefined;
  return {
    sessionId: 'SID',
    sessionManager: {
      getLeafId: () => 'u-entry',
      getBranch: () => branch,
      getEntries: () => [],
      getHeader: () => null,
    },
    modelRuntime: { getModel: () => undefined },
    subscribe: (l: (e: unknown) => void) => { listener = l; return () => undefined; },
    setAutoCompactionEnabled: () => undefined,
    getContextUsage: () => ({ tokens: 900_000, contextWindow: 1_000_000, percent: 90 }),
    getLastAssistantText: () => '',
    play: () => { for (const e of events) listener?.(e); },
  };
}

function makeAdapter(
  out: ExtensionToWebviewMessage[],
  notices?: Partial<NoticeSettings>,
): PiStreamAdapter {
  const models: ModelInfo[] = [{ value: 'claude-opus-4-8', displayName: 'Opus 4.8', description: '' }];
  return new PiStreamAdapter({
    onMessage: (m) => out.push(m),
    cwd: '/cwd',
    sessionId: () => 'SID',
    modelValue: () => 'claude-opus-4-8',
    supportedModels: () => models,
    permissionMode: () => 'default',
    budgetLimit: () => null,
    sessionCost: () => 0,
    // The switches default to the shipped settings' defaults, so a test that says nothing is
    // testing what a user with untouched settings gets.
    notices: () => ({ ...NOTICE_DEFAULTS, ...notices }),
    onBudgetStop: () => undefined,
    onUserMessageDelivered: () => null,
    onMidStreamEntryCommitted: () => undefined,
    promptEntryId: () => null,
    onTurnStateChanged: () => undefined,
    turnRunning: () => false,
    runAborted: () => false,
  });
}

/** Run the events through a subscribed adapter and return everything that reached the webview. */
function drive(events: unknown[], notices?: Parameters<typeof makeAdapter>[1], branch?: unknown[]): ExtensionToWebviewMessage[] {
  const out: ExtensionToWebviewMessage[] = [];
  const adapter = makeAdapter(out, notices);
  const session = fakeSession(events, branch);
  adapter.subscribe(session as never);
  adapter.beginTurn('c');
  out.length = 0;
  session.play();
  return out;
}

/** An assistant message_end carrying the diagnostics array pi copies from the Anthropic response. */
function assistantMessageEnd(diagnostics: unknown): unknown {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop',
      timestamp: 1_700_000_000_000,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      diagnostics,
    },
  };
}

describe('PiStreamAdapter: an aborted compaction explains itself (3A)', () => {
  /**
   * pi 0.85.0 hard-codes `willRetry: false` and omits `errorMessage` at all three of its `aborted: true`
   * emit sites, so this pins PASSTHROUGH of a hand-built event rather than behaviour a user can reach.
   * It is what catches a later pi that starts varying either field.
   */
  it('passes a hand-built willRetry through to the card unchanged', () => {
    const out = drive([
      { type: 'compaction_end', reason: 'threshold', result: undefined, aborted: true, willRetry: true },
    ]);

    const aborted = out.find((m) => m.type === 'compactionAborted');
    expect(aborted).toMatchObject({ type: 'compactionAborted', trigger: 'threshold', willRetry: true });
    expect(aborted && 'willRetry' in aborted && aborted.willRetry).toBe(true);
    expect(out.some((m) => m.type === 'statusUpdate' && m.status === 'ready')).toBe(true);
  });

  it('emits compactionAborted when pi supplies no errorMessage, which is every real abort today', () => {
    const out = drive([
      { type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: undefined },
      { type: 'compaction_end', reason: 'manual', result: undefined, aborted: true, willRetry: false },
    ]);

    const aborted = out.filter((m) => m.type === 'compactionAborted');
    expect(aborted).toHaveLength(1);
    expect(aborted[0]).toMatchObject({ trigger: 'manual', willRetry: false });
    // Never fabricated: pi gave no message, so the field is absent rather than an empty string.
    expect(aborted[0] && 'errorMessage' in aborted[0]).toBe(false);
  });

  /** Also passthrough only: pi 0.85.0 computes `errorMessage` as undefined whenever `aborted` is true. */
  it('passes a hand-built errorMessage through on an abort', () => {
    const out = drive([
      { type: 'compaction_end', reason: 'overflow', result: undefined, aborted: true, willRetry: true, errorMessage: 'Compaction aborted: request cancelled' },
    ]);

    expect(out.find((m) => m.type === 'compactionAborted')).toMatchObject({
      trigger: 'overflow',
      willRetry: true,
      errorMessage: 'Compaction aborted: request cancelled',
    });
  });

  it('reports an overflow compaction as overflow, not threshold', () => {
    const out = drive([
      { type: 'compaction_start', reason: 'overflow' },
      { type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000 } },
    ]);

    const pre = out.find((m) => m.type === 'preCompact');
    const triggering = out.find((m) => m.type === 'autoCompactTriggering');
    const boundary = out.find((m) => m.type === 'compactBoundary');
    for (const m of [pre, triggering, boundary]) {
      expect(m && 'trigger' in m && m.trigger).toBe('overflow');
      expect(m && 'trigger' in m && m.trigger).not.toBe('threshold');
    }
  });

  it('reports a threshold compaction as threshold and still clears the auto banners', () => {
    const out = drive([
      { type: 'compaction_start', reason: 'threshold' },
      { type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000 } },
    ]);

    expect(out.find((m) => m.type === 'preCompact')).toMatchObject({ trigger: 'threshold' });
    expect(out.find((m) => m.type === 'autoCompactTriggering')).toMatchObject({ trigger: 'threshold', percentUsed: 90 });
    expect(out.some((m) => m.type === 'autoCompactComplete')).toBe(true);
  });

  it('leaves the auto-compaction banners alone for a manual compaction', () => {
    const out = drive([
      { type: 'compaction_start', reason: 'manual' },
      { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000 } },
    ]);

    expect(out.find((m) => m.type === 'preCompact')).toMatchObject({ trigger: 'manual' });
    expect(out.some((m) => m.type === 'autoCompactTriggering')).toBe(false);
    expect(out.some((m) => m.type === 'autoCompactComplete')).toBe(false);
  });
});

describe('PiStreamAdapter: the compaction reports what it billed (3C)', () => {
  const usage = { input: 1200, output: 800, cacheRead: 400, cacheWrite: 100, totalTokens: 2500, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
  const endWithUsage = { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000, usage } };

  it('sums the four billed token buckets and sends the raw cost when the gate is on', () => {
    const out = drive([endWithUsage], { compactionCosts: true });

    expect(out.find((m) => m.type === 'compactBoundary')).toMatchObject({ billedTokens: 2500, billedCost: 0.03 });
  });

  it('sends a sub-cent cost raw and leaves the display threshold to the webview', () => {
    const cheap = { ...usage, cost: { ...usage.cost, total: 0.004 } };
    const out = drive(
      [{ ...endWithUsage, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000, usage: cheap } }],
      { compactionCosts: true },
    );

    expect(out.find((m) => m.type === 'compactBoundary')).toMatchObject({ billedTokens: 2500, billedCost: 0.004 });
  });

  it('omits both billing fields when the cost gate is off (its default)', () => {
    const out = drive([endWithUsage]);

    const boundary = out.find((m) => m.type === 'compactBoundary');
    expect(boundary).toMatchObject({ preTokens: 43000 });
    expect(boundary && 'billedTokens' in boundary).toBe(false);
    expect(boundary && 'billedCost' in boundary).toBe(false);
  });

  it('never fabricates billing when pi reports no usage', () => {
    const out = drive(
      [{ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'done', firstKeptEntryId: 'k1', tokensBefore: 43000 } }],
      { compactionCosts: true },
    );

    const boundary = out.find((m) => m.type === 'compactBoundary');
    expect(boundary && 'billedTokens' in boundary).toBe(false);
    expect(boundary && 'billedCost' in boundary).toBe(false);
  });
});

/**
 * Every `reason` below is one of the four codes Anthropic actually sends, taken from
 * `BetaThinkingDroppedInputTransformation` in the SDK's `resources/beta/messages/messages.d.ts`. pi
 * passes the diagnostic through untouched, so these are the only values that ever reach the adapter.
 * `path` is present on every real transformation and is deliberately not rendered: it indexes the wire
 * request (`messages.{i}.content.{j}`), not the transcript, so it names nothing the reader can find.
 */
describe('PiStreamAdapter: dropped thinking blocks reach the transcript (3B)', () => {
  const oneDrop = [
    {
      type: 'anthropic_input_transformations',
      timestamp: 1_700_000_000_000,
      details: { transformations: [{ type: 'thinking_dropped', path: 'messages.4.content.0', reason: 'prefix_binding_mismatch' }] },
    },
  ];

  it('emits thinkingDroppedNotice at count 1 with both settings at their defaults', () => {
    vi.mocked(log).mockClear();
    const out = drive([assistantMessageEnd(oneDrop)]);

    expect(out.find((m) => m.type === 'thinkingDroppedNotice')).toEqual({
      type: 'thinkingDroppedNotice',
      provider: 'anthropic',
      count: 1,
      reasons: [{ text: { message: 'the conversation changed since the reasoning was written' }, count: 1 }],
      timestamp: 1_700_000_000_000,
    });
    // The cost gate is off by default and must not be what decides this. A correctness signal ships on.
    expect(out.some((m) => m.type === 'cacheMissNotice')).toBe(false);
    // The log line is what tells a drop apart from a 400 or a compaction in a user's log, by Anthropic's own code.
    expect(log).toHaveBeenCalledWith(
      '[PiStreamAdapter] %s dropped %d new reasoning block(s), %d in the request: %s',
      'anthropic',
      1,
      1,
      'prefix_binding_mismatch x1',
    );
  });

  it('sends each distinct reason once with its count, in the order Anthropic first gave it', () => {
    vi.mocked(log).mockClear();
    const drop = (index: number, reason: string) => ({ type: 'thinking_dropped', path: `messages.${index}.content.0`, reason });
    const prefixDrops = [1, 3, 5, 7, 9].map((index) => drop(index, 'prefix_binding_mismatch'));
    const out = drive([
      assistantMessageEnd([
        {
          type: 'anthropic_input_transformations',
          timestamp: 1,
          details: { transformations: [prefixDrops[0], drop(2, 'model_binding_mismatch'), ...prefixDrops.slice(1), drop(11, 'model_binding_mismatch')] },
        },
      ]),
    ]);

    expect(out.find((m) => m.type === 'thinkingDroppedNotice')).toMatchObject({
      count: 7,
      reasons: [
        { text: { message: 'the conversation changed since the reasoning was written' }, count: 5 },
        { text: { message: 'a different model wrote the reasoning, and the requested model may not read it' }, count: 2 },
      ],
    });
    expect(log).toHaveBeenCalledWith(expect.any(String), 'anthropic', 7, 7, 'prefix_binding_mismatch x5, model_binding_mismatch x2');
  });

  it('explains all four binding-check codes rather than printing the enum', () => {
    const out = drive([
      assistantMessageEnd([
        {
          type: 'anthropic_input_transformations',
          timestamp: 1,
          details: {
            transformations: [
              { type: 'thinking_dropped', path: 'messages.1.content.0', reason: 'model_binding_mismatch' },
              { type: 'thinking_dropped', path: 'messages.2.content.0', reason: 'prefix_binding_mismatch' },
              { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'organization_binding_mismatch' },
              { type: 'thinking_dropped', path: 'messages.4.content.0', reason: 'end_user_binding_mismatch' },
            ],
          },
        },
      ]),
    ]);

    const notice = out.find((m) => m.type === 'thinkingDroppedNotice');
    expect(notice).toMatchObject({
      count: 4,
      reasons: [
        { text: { message: 'a different model wrote the reasoning, and the requested model may not read it' }, count: 1 },
        { text: { message: 'the conversation changed since the reasoning was written' }, count: 1 },
        { text: { message: 'the reasoning was written under a different organization' }, count: 1 },
        { text: { message: 'the reasoning was written for a different end user' }, count: 1 },
      ],
    });
    // No raw code and no wire path survives into what the user reads.
    const rendered = notice?.type === 'thinkingDroppedNotice' ? notice.reasons.map((reason) => englishText(reason.text)).join(' ') : '';
    expect(rendered).not.toContain('_binding_mismatch');
    expect(rendered).not.toContain('messages.');
  });

  it('falls back to the raw code for a reason it does not recognize', () => {
    const out = drive([
      assistantMessageEnd([
        {
          type: 'anthropic_input_transformations',
          timestamp: 1,
          details: { transformations: [{ type: 'thinking_dropped', path: 'messages.7', reason: 'some_future_mismatch' }] },
        },
      ]),
    ]);

    // Hiding a code Damocles has no sentence for would leave the card saying a drop happened for no
    // stated reason. The code is at least greppable.
    expect(out.find((m) => m.type === 'thinkingDroppedNotice')).toMatchObject({
      count: 1,
      reasons: [{ text: { message: '{0}', args: ['some_future_mismatch'] }, count: 1 }],
    });
  });

  it('suppresses the notice when notices.reasoningDrops is false', () => {
    const out = drive([assistantMessageEnd(oneDrop)], { reasoningDrops: false });

    expect(out.some((m) => m.type === 'thinkingDroppedNotice')).toBe(false);
    // Nothing else changes: the turn's own messages still arrive.
    expect(out.some((m) => m.type === 'tokenUsageUpdate' || m.type === 'assistant')).toBe(true);
  });

  it('sends three drops of three reasons as three reasons', () => {
    const out = drive([
      assistantMessageEnd([
        {
          type: 'anthropic_input_transformations',
          timestamp: 1,
          details: {
            transformations: [
              { type: 'thinking_dropped', path: 'messages.2', reason: 'organization_binding_mismatch' },
              { type: 'thinking_dropped', reason: 'model_binding_mismatch' },
              // `reason` is required on the real type, so a missing one means pi or Anthropic changed
              // the shape. The card still counts the drop rather than dropping it silently.
              { type: 'thinking_dropped', path: 'messages.9' },
            ],
          },
        },
      ]),
    ]);

    expect(out.find((m) => m.type === 'thinkingDroppedNotice')).toMatchObject({
      count: 3,
      reasons: [
        { text: { message: 'the reasoning was written under a different organization' }, count: 1 },
        { text: { message: 'a different model wrote the reasoning, and the requested model may not read it' }, count: 1 },
        { text: { message: 'unknown reason' }, count: 1 },
      ],
    });
  });

  it('ignores transformations that are not thinking drops', () => {
    const out = drive([
      assistantMessageEnd([
        { type: 'anthropic_input_transformations', timestamp: 1, details: { transformations: [{ type: 'tool_result_truncated', path: 'messages.1' }] } },
        { type: 'some_other_diagnostic', timestamp: 1, details: { transformations: [{ type: 'thinking_dropped', reason: 'wrong diagnostic' }] } },
      ]),
    ]);

    expect(out.some((m) => m.type === 'thinkingDroppedNotice')).toBe(false);
  });

  it('survives a malformed diagnostic without breaking the turn', () => {
    const out = drive([
      assistantMessageEnd([
        { type: 'anthropic_input_transformations', timestamp: 1, details: { transformations: 'not-an-array' } },
        { type: 'anthropic_input_transformations', timestamp: 1, details: { transformations: [null, 7, 'x'] } },
      ]),
    ]);

    expect(out.some((m) => m.type === 'thinkingDroppedNotice')).toBe(false);
    expect(out.some((m) => m.type === 'tokenUsageUpdate' || m.type === 'assistant')).toBe(true);
  });

  it('emits nothing when the message carries no diagnostics at all', () => {
    const out = drive([assistantMessageEnd(undefined)]);

    expect(out.some((m) => m.type === 'thinkingDroppedNotice')).toBe(false);
  });
});

/**
 * A stale block stays in the transcript, so every later request re-sends it and Anthropic reports it
 * again. The notice reports a drop once, on the request that first lost it, measured against the
 * previous request's report as pi persisted it on the branch.
 */
describe('PiStreamAdapter: a dropped thinking block is reported once', () => {
  const prefix = 'prefix_binding_mismatch';
  const dropsAt = (...paths: (string | undefined)[]) => [
    {
      type: 'anthropic_input_transformations',
      timestamp: 1,
      details: { transformations: paths.map((path) => ({ type: 'thinking_dropped', path, reason: prefix })) },
    },
  ];
  const earlierRequest = (diagnostics: unknown, stopReason = 'toolUse') => ({
    type: 'message',
    id: `a-${stopReason}`,
    parentId: 'u-entry',
    timestamp: '',
    message: { role: 'assistant', content: [], stopReason, timestamp: 1, diagnostics },
  });
  const notice = (out: ExtensionToWebviewMessage[]) => out.find((m) => m.type === 'thinkingDroppedNotice');

  it('stays silent when the previous request already lost the same blocks', () => {
    const out = drive(
      [assistantMessageEnd(dropsAt('messages.2.content.0', 'messages.5.content.0'))],
      undefined,
      [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0', 'messages.5.content.0'))],
    );

    expect(notice(out)).toBeUndefined();
  });

  it('counts only the blocks the previous request still had', () => {
    const out = drive(
      [assistantMessageEnd(dropsAt('messages.2.content.0', 'messages.5.content.0', 'messages.9.content.0'))],
      undefined,
      [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0'))],
    );

    expect(notice(out)).toMatchObject({ count: 2 });
  });

  it('compares with the last completed request, past an aborted one that carries no diagnostics', () => {
    const out = drive(
      [assistantMessageEnd(dropsAt('messages.2.content.0'))],
      undefined,
      [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0')), earlierRequest(undefined, 'aborted')],
    );

    expect(notice(out)).toBeUndefined();
  });

  it('reports every drop after a compaction, which renumbers the request', () => {
    const out = drive(
      [assistantMessageEnd(dropsAt('messages.2.content.0', 'messages.5.content.0'))],
      undefined,
      [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0', 'messages.5.content.0')), { type: 'compaction', id: 'c', parentId: 'a-toolUse', timestamp: '' }],
    );

    expect(notice(out)).toMatchObject({ count: 2 });
  });

  it('reports every drop after a context edit that omits a message, and none after one that only replaces content', () => {
    const before = [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0'))];
    const edit = (replacement: unknown) => ({ type: 'context_edit', id: 'e', parentId: 'a-toolUse', timestamp: '', targetId: 'a-toolUse', replacement });

    const omitted = drive([assistantMessageEnd(dropsAt('messages.2.content.0'))], undefined, [...before, edit(null)]);
    const replaced = drive([assistantMessageEnd(dropsAt('messages.2.content.0'))], undefined, [...before, edit({ content: 'x' })]);

    expect(notice(omitted)).toMatchObject({ count: 1 });
    expect(notice(replaced)).toBeUndefined();
  });

  it('counts a drop without a path as new, since nothing can match it to an earlier report', () => {
    const out = drive(
      [assistantMessageEnd(dropsAt('messages.2.content.0', undefined))],
      undefined,
      [USER_ENTRY, earlierRequest(dropsAt('messages.2.content.0', undefined))],
    );

    expect(notice(out)).toMatchObject({ count: 1, reasons: [{ text: { message: 'the conversation changed since the reasoning was written' }, count: 1 }] });
  });
});

describe('PiStreamAdapter: a cache warm reaches the transcript', () => {
  const warm = (cost: number, note?: string) => ({
    type: 'entry_appended',
    entry: {
      type: 'usage',
      id: `w-${cost}`,
      parentId: 'u-entry',
      timestamp: '2026-01-02T03:04:05.000Z',
      kind: 'cache_warm',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      usage: { input: 0, output: 1, cacheRead: 50_000, cacheWrite: 0, totalTokens: 50_001, cost: { input: 0, output: 0, cacheRead: cost, cacheWrite: 0, total: cost } },
      ...(note ? { note } : {}),
    },
  });

  it('sends each warm\'s cost and note, timed by its entry, with cache warming notices on', () => {
    const out = drive([warm(0.015), warm(0.02, 'extension override')], { cacheWarming: true });

    expect(out.filter((m) => m.type === 'cacheWarmingNotice')).toEqual([
      { type: 'cacheWarmingNotice', cost: 0.015, timestamp: Date.parse('2026-01-02T03:04:05.000Z') },
      { type: 'cacheWarmingNotice', cost: 0.02, note: { message: 'extension override' }, timestamp: Date.parse('2026-01-02T03:04:05.000Z') },
    ]);
  });

  it('sends a note pi does not write as the extension wrote it', () => {
    const out = drive([warm(0.02, 'held by my-extension')], { cacheWarming: true });

    expect(out.find((m) => m.type === 'cacheWarmingNotice')).toMatchObject({ note: { message: '{0}', args: ['held by my-extension'] } });
  });

  it('survives a warm whose usage or timestamp is malformed, sending a zero cost at a real time, or nothing without usage', () => {
    const empty = { ...warm(0.015), entry: { ...warm(0.015).entry, usage: {}, timestamp: 'not a date' } };
    const missing = { ...warm(0.015), entry: { ...warm(0.015).entry, usage: null } };

    const sent = drive([empty, missing], { cacheWarming: true }).filter((m): m is Extract<ExtensionToWebviewMessage, { type: 'cacheWarmingNotice' }> => m.type === 'cacheWarmingNotice');

    expect(sent).toMatchObject([{ type: 'cacheWarmingNotice', cost: 0 }]);
    expect(Number.isFinite(sent[0]?.timestamp)).toBe(true);
  });

  it('sends none with cache warming notices off, their default', () => {
    expect(drive([warm(0.015)]).some((m) => m.type === 'cacheWarmingNotice')).toBe(false);
  });

  it('sends none for a usage entry of another kind', () => {
    const other = { ...warm(0.015), entry: { ...warm(0.015).entry, kind: 'background' } };
    expect(drive([other], { cacheWarming: true }).some((m) => m.type === 'cacheWarmingNotice')).toBe(false);
  });
});

/**
 * pi records the reasoning items an OpenAI Responses request withheld as `openai_input_transformations`, and OpenAI
 * reports a removed item again on every later request that replays it, so only an item id the previous response did not
 * report is news.
 */
describe('PiStreamAdapter: OpenAI reasoning removals reach the transcript', () => {
  const withheld = (...items: Array<[id: string | undefined, reason: string]>) => [
    {
      type: 'openai_input_transformations',
      timestamp: 1,
      details: { transformations: items.map(([id, reason]) => ({ type: 'reasoning', ...(id === undefined ? {} : { id }), action: 'removed', reason })) },
    },
  ];
  const removals = (...reasons: string[]) => withheld(...reasons.map((reason, index): [string, string] => [`rs_${index}`, reason]));
  const earlierRequest = (diagnostics: unknown) => ({
    type: 'message',
    id: 'a-prev',
    parentId: 'u-entry',
    timestamp: '',
    message: { role: 'assistant', content: [], stopReason: 'toolUse', timestamp: 1, diagnostics },
  });
  const notices = (out: ExtensionToWebviewMessage[]) => out.filter((m) => m.type === 'thinkingDroppedNotice');

  it('shows one notice naming each reason for a turn that lost reasoning', () => {
    const out = drive([assistantMessageEnd(removals('prefix_mismatch', 'organization_mismatch'))]);

    expect(notices(out)).toEqual([{
      type: 'thinkingDroppedNotice',
      provider: 'openai',
      count: 2,
      reasons: [
        { text: { message: 'the conversation changed since the reasoning was written' }, count: 1 },
        { text: { message: 'the reasoning was written under a different organization' }, count: 1 },
      ],
      timestamp: 1_700_000_000_000,
    }]);
  });

  it('shows none for a response that re-reports the previous response\'s count', () => {
    const out = drive(
      [assistantMessageEnd(removals('prefix_mismatch', 'prefix_mismatch'))],
      undefined,
      [USER_ENTRY, earlierRequest(removals('prefix_mismatch', 'prefix_mismatch'))],
    );

    expect(notices(out)).toEqual([]);
  });

  it('reports only the items the previous response had not withheld, with only their reasons', () => {
    const out = drive(
      [assistantMessageEnd(withheld(['rs_a', 'prefix_mismatch'], ['rs_b', 'prefix_mismatch'], ['rs_c', 'organization_mismatch']))],
      undefined,
      [USER_ENTRY, earlierRequest(withheld(['rs_a', 'prefix_mismatch'], ['rs_b', 'prefix_mismatch']))],
    );

    expect(notices(out)).toEqual([{
      type: 'thinkingDroppedNotice',
      provider: 'openai',
      count: 1,
      reasons: [{ text: { message: 'the reasoning was written under a different organization' }, count: 1 }],
      timestamp: 1_700_000_000_000,
    }]);
  });

  it('reports a newly withheld item though as many items are withheld as before', () => {
    const out = drive(
      [assistantMessageEnd(withheld(['rs_a', 'prefix_mismatch'], ['rs_c', 'model_mismatch']))],
      undefined,
      [USER_ENTRY, earlierRequest(withheld(['rs_a', 'prefix_mismatch'], ['rs_b', 'prefix_mismatch']))],
    );

    expect(notices(out)).toMatchObject([{ provider: 'openai', count: 1, reasons: [{ text: { message: 'a different model wrote the reasoning, and the requested model may not read it' }, count: 1 }] }]);
  });

  it('counts items without an id against the previous response\'s items without one', () => {
    const out = drive(
      [assistantMessageEnd(withheld([undefined, 'prefix_mismatch'], [undefined, 'prefix_mismatch'], [undefined, 'prefix_mismatch']))],
      undefined,
      [USER_ENTRY, earlierRequest(withheld([undefined, 'prefix_mismatch'], [undefined, 'prefix_mismatch']))],
    );

    expect(notices(out)).toMatchObject([{ provider: 'openai', count: 1 }]);
  });

  it('compares only with an earlier report from the same provider', () => {
    const anthropicDrops = [{
      type: 'anthropic_input_transformations',
      timestamp: 1,
      details: { transformations: [1, 2, 3].map((index) => ({ type: 'thinking_dropped', path: `messages.${index}.content.0`, reason: 'model_binding_mismatch' })) },
    }];
    const out = drive([assistantMessageEnd(removals('model_mismatch'))], undefined, [USER_ENTRY, earlierRequest(anthropicDrops)]);

    expect(notices(out)).toMatchObject([{ provider: 'openai', count: 1, reasons: [{ text: { message: 'a different model wrote the reasoning, and the requested model may not read it' }, count: 1 }] }]);
  });

  it('stays silent when reasoning drop notices are off', () => {
    expect(notices(drive([assistantMessageEnd(removals('prefix_mismatch'))], { reasoningDrops: false }))).toEqual([]);
  });
});
