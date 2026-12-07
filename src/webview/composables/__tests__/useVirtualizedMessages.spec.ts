import { describe, it, expect } from 'vitest';
import { ref } from 'vue';
import type { ChatMessage, CompactMarker, CacheMissNotice, CacheWarmingNotice, CompactionAbortedNotice, ThinkingDroppedNotice } from '@shared/types/session';
import { useVirtualizedMessages } from '../useVirtualizedMessages';
import { at } from '@/__tests__/helpers';
import type { DesignTranscriptCard } from '@/stores/useDesignStore';

interface BuildExtras {
  compactMarkers?: CompactMarker[];
  compactionAbortedNotices?: CompactionAbortedNotice[];
  thinkingDroppedNotices?: ThinkingDroppedNotice[];
  cacheWarmingNotices?: CacheWarmingNotice[];
}

function build(messages: ChatMessage[], cacheMissNotices: CacheMissNotice[] = [], extras: BuildExtras = {}) {
  return useVirtualizedMessages({
    messages: ref(messages),
    compactMarkers: ref<CompactMarker[]>(extras.compactMarkers ?? []),
    cacheMissNotices: ref<CacheMissNotice[]>(cacheMissNotices),
    compactionAbortedNotices: ref<CompactionAbortedNotice[]>(extras.compactionAbortedNotices ?? []),
    thinkingDroppedNotices: ref<ThinkingDroppedNotice[]>(extras.thinkingDroppedNotices ?? []),
    cacheWarmingNotices: ref<CacheWarmingNotice[]>(extras.cacheWarmingNotices ?? []),
    streamingMessageId: ref<string | null>(null),
  });
}

describe('useVirtualizedMessages refusal handling', () => {
  it('emits a single refusal-message item for a role:refusal message', () => {
    const refusal: ChatMessage = {
      id: 'r1',
      role: 'refusal',
      content: 'declined for safety',
      refusalExplanation: 'declined for safety',
      refusalCategory: 'cyber',
      timestamp: 1,
    };
    const { items } = build([refusal]);

    expect(items.value).toHaveLength(1);
    const item = at(items.value, 0);
    expect(item.type).toBe('refusal-message');
    expect(item.id).toBe('refusal-r1');
    expect(item.text).toBe('declined for safety');
    expect(item.message.refusalCategory).toBe('cyber');
  });

  it('does not emit a stray text bubble for an empty-content assistant turn preceding a refusal', () => {
    const assistant: ChatMessage = {
      id: 'a1',
      role: 'assistant',
      content: '',
      timestamp: 1,
    };
    const refusal: ChatMessage = {
      id: 'r1',
      role: 'refusal',
      content: '',
      refusalExplanation: null,
      refusalCategory: null,
      timestamp: 2,
    };
    const { items } = build([assistant, refusal]);

    expect(items.value).toHaveLength(1);
    expect(at(items.value, 0).type).toBe('refusal-message');
  });
});

describe('useVirtualizedMessages cache-miss notice interleaving', () => {
  it('places a cache-miss-notice at the correct position between two messages', () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 100 };
    const second: ChatMessage = { id: 'u2', role: 'user', content: 'second', timestamp: 300 };
    // Store ids are prefix-free (`<timestamp>-<seq>`); the virtualizer namespaces with `cache-miss-`.
    const notice: CacheMissNotice = {
      id: '200-0',
      missedTokens: 12000,
      missedCost: 0.42,
      idleMs: 6 * 60 * 1000,
      modelChanged: false,
      timestamp: 200,
    };

    const { items } = build([first, second], [notice]);

    const types = items.value.map(i => i.type);
    expect(types).toEqual(['user-message', 'cache-miss-notice', 'user-message']);

    const noticeItem = at(items.value, 1);
    expect(noticeItem.type).toBe('cache-miss-notice');
    // Namespaced once — no `cache-miss-cache-miss-` double prefix.
    expect(noticeItem.id).toBe('cache-miss-200-0');
    expect(noticeItem.notice).toEqual(notice);
  });

  it('emits a trailing cache-miss-notice when its timestamp is after the last message', () => {
    const only: ChatMessage = { id: 'u1', role: 'user', content: 'hello', timestamp: 100 };
    const notice: CacheMissNotice = {
      id: '500-0',
      missedTokens: 2048,
      missedCost: 0,
      idleMs: 1000,
      modelChanged: true,
      timestamp: 500,
    };

    const { items } = build([only], [notice]);

    const types = items.value.map(i => i.type);
    expect(types).toEqual(['user-message', 'cache-miss-notice']);
    expect(at(items.value, 1).notice).toEqual(notice);
  });
});

describe('useVirtualizedMessages compaction-aborted interleaving', () => {
  it('places a compaction-aborted-notice between the two messages it fell between', () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 100 };
    const second: ChatMessage = { id: 'u2', role: 'user', content: 'second', timestamp: 300 };
    const aborted: CompactionAbortedNotice = {
      id: '200-0',
      trigger: 'overflow',
      willRetry: true,
      timestamp: 200,
    };

    const { items } = build([first, second], [], { compactionAbortedNotices: [aborted] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'compaction-aborted-notice', 'user-message']);
    const item = at(items.value, 1);
    expect(item.id).toBe('compaction-aborted-200-0');
    expect(item.compactionAborted).toEqual(aborted);
  });

  it('emits a trailing compaction-aborted-notice when the abort outlives the last message', () => {
    const only: ChatMessage = { id: 'u1', role: 'user', content: 'hello', timestamp: 100 };
    const aborted: CompactionAbortedNotice = {
      id: '500-0',
      trigger: 'threshold',
      willRetry: false,
      errorMessage: 'summary model refused',
      timestamp: 500,
    };

    const { items } = build([only], [], { compactionAbortedNotices: [aborted] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'compaction-aborted-notice']);
    expect(at(items.value, 1).compactionAborted).toEqual(aborted);
  });
});

describe('useVirtualizedMessages thinking-dropped interleaving', () => {
  it('places a thinking-dropped-notice at its timestamp and namespaces the id once', () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 100 };
    const second: ChatMessage = { id: 'a1', role: 'assistant', content: 'reply', timestamp: 300 };
    const dropped: ThinkingDroppedNotice = {
      id: '200-0',
      provider: 'anthropic',
      count: 2,
      reasons: [{ text: { message: 'signature mismatch at content[0]' }, count: 1 }, { text: { message: 'unknown reason' }, count: 1 }],
      timestamp: 200,
    };

    const { items } = build([first, second], [], { thinkingDroppedNotices: [dropped] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'thinking-dropped-notice', 'text-block']);
    const item = at(items.value, 1);
    expect(item.id).toBe('thinking-dropped-200-0');
    expect(item.thinkingDropped).toEqual(dropped);
  });

  it('emits a trailing thinking-dropped-notice when it lands after the last message', () => {
    const only: ChatMessage = { id: 'u1', role: 'user', content: 'hello', timestamp: 100 };
    const dropped: ThinkingDroppedNotice = { id: '500-0', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 500 };

    const { items } = build([only], [], { thinkingDroppedNotices: [dropped] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'thinking-dropped-notice']);
    expect(at(items.value, 1).thinkingDropped).toEqual(dropped);
  });
});

describe('useVirtualizedMessages cache warming notices', () => {
  const warm = (id: string, cost: number, afterMessageId: string | null, note?: string, timestamp = 1): CacheWarmingNotice => ({ id, cost, timestamp, afterMessageId, ...(note ? { note: { message: note } } : {}) });
  const user: ChatMessage = { id: 'u1', role: 'user', content: 'hi', timestamp: 100 };
  // A replayed reply is stamped when replayed, so it sorts after the next prompt's own time.
  const reply: ChatMessage = { id: 'a1', role: 'assistant', content: 'hello', timestamp: 9_000 };
  const next: ChatMessage = { id: 'u2', role: 'user', content: 'again', timestamp: 200 };

  it('places a warm after the message it followed, whatever the timestamps say', () => {
    const { items } = build([user, reply, next], [], { cacheWarmingNotices: [warm('w1', 0.01, 'a1')] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'text-block', 'cache-warming-notice', 'user-message']);
    expect(at(items.value, 2).id).toBe('cache-warming-w1');
  });

  it('joins back-to-back warms with the same note into one notice with their summed cost', () => {
    const { items } = build([user, reply], [], {
      cacheWarmingNotices: [warm('w1', 0.01, 'a1'), warm('w2', 0.02, 'a1'), warm('w3', 0.04, 'a1', 'extension override'), warm('w3b', 0.16, 'a1', 'extension override'), warm('w4', 0.08, 'a1')],
    });

    const warmings = items.value.filter(i => i.type === 'cache-warming-notice').map(i => i.cacheWarming);
    expect(warmings).toEqual([
      { id: 'w1', cost: 0.01 + 0.02, timestamp: 1, afterMessageId: 'a1' },
      { id: 'w3', cost: 0.04 + 0.16, note: { message: 'extension override' }, timestamp: 1, afterMessageId: 'a1' },
      { id: 'w4', cost: 0.08, timestamp: 1, afterMessageId: 'a1' },
    ]);
  });

  it('places warms among the gap\'s other notices by time, and joins no warms another notice separates', () => {
    const answered: ChatMessage = { id: 'a1', role: 'assistant', content: 'hello', timestamp: 200 };
    const aborted: CompactionAbortedNotice = { id: 'x1', trigger: 'threshold', willRetry: false, timestamp: 400 };

    const { items } = build([user, answered], [], {
      cacheWarmingNotices: [warm('w1', 0.01, 'a1', undefined, 300), warm('w2', 0.02, 'a1', undefined, 500)],
      compactionAbortedNotices: [aborted],
    });

    expect(items.value.slice(2).map(i => i.id)).toEqual(['cache-warming-w1', 'compaction-aborted-x1', 'cache-warming-w2']);
    expect(items.value.filter(i => i.type === 'cache-warming-notice').map(i => i.cacheWarming?.cost)).toEqual([0.01, 0.02]);
  });

  it('keeps warms a message separates apart', () => {
    const { items } = build([user, reply, next], [], { cacheWarmingNotices: [warm('w1', 0.01, 'a1'), warm('w2', 0.02, 'u2')] });

    expect(items.value.map(i => i.type)).toEqual(['user-message', 'text-block', 'cache-warming-notice', 'user-message', 'cache-warming-notice']);
  });
});

describe('useVirtualizedMessages compaction trigger', () => {
  it('carries threshold and overflow through as distinct marker triggers', () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 100 };
    const second: ChatMessage = { id: 'u2', role: 'user', content: 'second', timestamp: 500 };
    const thresholdMarker: CompactMarker = { id: 'c1', timestamp: 200, trigger: 'threshold', preTokens: 90_000 };
    const overflowMarker: CompactMarker = { id: 'c2', timestamp: 300, trigger: 'overflow', preTokens: 95_000 };

    const { items } = build([first, second], [], { compactMarkers: [thresholdMarker, overflowMarker] });

    const markers = items.value.filter(i => i.type === 'compact-marker');
    expect(markers.map(m => m.marker?.trigger)).toEqual(['threshold', 'overflow']);
  });
});

describe('useVirtualizedMessages with a message list that is not sorted by timestamp', () => {
  // markQueueProcessed moves a processed queued bubble to the end of the array keeping its older
  // timestamp, so the message before the last one can hold a higher timestamp than the last one.
  const outOfOrder: ChatMessage[] = [
    { id: 'u1', role: 'user', content: 'first', timestamp: 100 },
    { id: 'q2', role: 'user', content: 'second queued', timestamp: 250 },
    { id: 'q1', role: 'user', content: 'first queued', timestamp: 200 },
  ];

  it('emits one compaction-aborted item for an abort that falls inside the highest gap', () => {
    const aborted: CompactionAbortedNotice = { id: 'compaction-aborted-230-0', trigger: 'threshold', willRetry: true, timestamp: 230 };

    const { items } = build(outOfOrder, [], { compactionAbortedNotices: [aborted] });

    const emitted = items.value.filter(i => i.type === 'compaction-aborted-notice');
    expect(emitted).toHaveLength(1);
    expect(new Set(items.value.map(i => i.id)).size).toBe(items.value.length);
  });

  it('emits one cache-miss item for a notice that falls inside the highest gap', () => {
    const notice: CacheMissNotice = { id: '230-0', missedTokens: 900, missedCost: 0.01, idleMs: 1000, modelChanged: false, timestamp: 230 };

    const { items } = build(outOfOrder, [notice]);

    expect(items.value.filter(i => i.type === 'cache-miss-notice')).toHaveLength(1);
    expect(new Set(items.value.map(i => i.id)).size).toBe(items.value.length);
  });

  it('emits one compact marker for a boundary that falls inside the highest gap', () => {
    const marker: CompactMarker = { id: 'c1', timestamp: 230, trigger: 'threshold', preTokens: 90_000 };

    const { items } = build(outOfOrder, [], { compactMarkers: [marker] });

    expect(items.value.filter(i => i.type === 'compact-marker')).toHaveLength(1);
    expect(new Set(items.value.map(i => i.id)).size).toBe(items.value.length);
  });

  it('still emits a trailing notice that outlives every message', () => {
    const aborted: CompactionAbortedNotice = { id: '900-0', trigger: 'overflow', willRetry: false, timestamp: 900 };

    const { items } = build(outOfOrder, [], { compactionAbortedNotices: [aborted] });

    const types = items.value.map(i => i.type);
    expect(types).toEqual(['user-message', 'user-message', 'user-message', 'compaction-aborted-notice']);
  });
});

describe('useVirtualizedMessages ordering inside one message gap', () => {
  it('orders two notices of different types by timestamp', () => {
    const first: ChatMessage = { id: 'u1', role: 'user', content: 'first', timestamp: 100 };
    const second: ChatMessage = { id: 'u2', role: 'user', content: 'second', timestamp: 300 };
    const dropped: ThinkingDroppedNotice = { id: '110-0', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 110 };
    const aborted: CompactionAbortedNotice = { id: '290-0', trigger: 'threshold', willRetry: true, timestamp: 290 };

    const { items } = build([first, second], [], { compactionAbortedNotices: [aborted], thinkingDroppedNotices: [dropped] });

    expect(items.value.map(i => i.type)).toEqual([
      'user-message',
      'thinking-dropped-notice',
      'compaction-aborted-notice',
      'user-message',
    ]);
  });
});

describe('useVirtualizedMessages team management calls', () => {
  it('keeps a resume_team call, which renders its team card, and drops cancel_team', () => {
    const message = {
      id: 'm1', role: 'assistant', content: '', timestamp: 1,
      toolCalls: [
        { id: 'tc-resume', name: 'resume_team', input: { team_id: 't' }, status: 'running' },
        { id: 'tc-cancel', name: 'cancel_team', input: { team_id: 't' }, status: 'completed' },
      ],
    } as unknown as ChatMessage;

    const items = build([message]).items.value.filter((i) => i.type === 'tool-call');

    expect(items.map((i) => i.toolCall?.id)).toEqual(['tc-resume']);
  });
});

describe('useVirtualizedMessages effort badge placement', () => {
  let clock = 0;
  const user = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'user', content: id, timestamp: ++clock, ...over });
  const reply = (id: string, effort: ChatMessage['effort'], over: Partial<ChatMessage> = {}): ChatMessage => ({
    id,
    role: 'assistant',
    content: id,
    contentBlocks: [{ type: 'text', text: id }],
    timestamp: ++clock,
    ...(effort ? { effort } : {}),
    ...over,
  });
  /** Each badge as `<item id>:<effort>`, in transcript order. */
  const badges = (messages: ChatMessage[]): string[] =>
    build(messages).items.value.filter((i) => i.effort).map((i) => `${i.id}:${i.effort}`);

  it("shows the effort once per turn, on the turn's first reply", () => {
    expect(badges([user('u1'), reply('a1', 'high'), reply('a2', 'high'), reply('a3', 'high')])).toEqual(['text-a1-0:high']);
  });

  it('shows a second badge where the level changes within a turn, and again after the change reverts', () => {
    expect(badges([user('u1'), reply('a1', 'high'), reply('a2', 'high'), reply('a3', 'low'), reply('a4', 'high')]))
      .toEqual(['text-a1-0:high', 'text-a3-0:low', 'text-a4-0:high']);
  });

  it('shows the effort again on the next turn, at its new level', () => {
    expect(badges([user('u1'), reply('a1', 'high'), user('u2'), reply('a2', 'high'), user('u3'), reply('a3', 'max')]))
      .toEqual(['text-a1-0:high', 'text-a2-0:high', 'text-a3-0:max']);
  });

  it('puts the badge on the thinking header when the reply has one, else before its first text block', () => {
    const thought = reply('a1', 'medium', { thinking: 'pondering', thinkingDuration: 2 });
    expect(badges([user('u1'), thought])).toEqual(['thinking-a1:medium']);
  });

  it('carries the badge to the next reply when a reply has neither thinking nor text to hold it', () => {
    const toolsOnly = reply('a1', 'high', {
      content: '',
      contentBlocks: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }],
      toolCalls: [{ id: 't1', name: 'Read', input: {}, status: 'completed' }],
    });
    expect(badges([user('u1'), toolsOnly, reply('a2', 'high')])).toEqual(['text-a2-0:high']);
  });

  it('a steer chip addressed to a subagent does not start a new turn', () => {
    const chip = user('chip', { isInjected: true, steerTarget: { agentId: 'agent-1' } });
    expect(badges([user('u1'), reply('a1', 'high'), chip, reply('a2', 'high')])).toEqual(['text-a1-0:high']);
  });

  it('shows no badge for replies without an effort', () => {
    expect(badges([user('u1'), reply('a1', undefined), reply('a2', undefined)])).toEqual([]);
  });
});

/** The engine keys measured heights by row id, so a reply that changed id on commit would lose its height. */
describe('useVirtualizedMessages streaming text identity', () => {
  function rowOf(message: ChatMessage, streaming: boolean) {
    const { items } = useVirtualizedMessages({
      messages: ref([message]),
      compactMarkers: ref<CompactMarker[]>([]),
      cacheMissNotices: ref<CacheMissNotice[]>([]),
      compactionAbortedNotices: ref<CompactionAbortedNotice[]>([]),
      thinkingDroppedNotices: ref<ThinkingDroppedNotice[]>([]),
      streamingMessageId: ref<string | null>(streaming ? message.id : null),
    });
    return items.value.filter((item) => item.type === 'streaming-text' || item.type === 'text-block').map((item) => `${item.type}:${item.id}`);
  }

  it('keeps the row id when the text of a message with no blocks yet is committed', () => {
    const streaming: ChatMessage = { id: 'a1', role: 'assistant', content: 'partial', contentBlocks: [], timestamp: 1 };
    const committed: ChatMessage = { ...streaming, content: 'partial reply', contentBlocks: [{ type: 'text', text: 'partial reply' }] };

    expect(rowOf(streaming, true)).toEqual(['streaming-text:text-a1-0']);
    expect(rowOf(committed, false)).toEqual(['text-block:text-a1-0']);
  });

  it('keeps the row id when trailing text after a tool call is committed as the next block', () => {
    const tool = { type: 'tool_use' as const, id: 't1', name: 'Read', input: {} };
    const streaming: ChatMessage = {
      id: 'a1',
      role: 'assistant',
      content: 'beforeafter',
      contentBlocks: [{ type: 'text', text: 'before' }, tool],
      toolCalls: [{ id: 't1', name: 'Read', input: {}, status: 'completed' }],
      timestamp: 1,
    };
    const committed: ChatMessage = { ...streaming, contentBlocks: [{ type: 'text', text: 'before' }, tool, { type: 'text', text: 'after' }] };

    expect(rowOf(streaming, true)).toEqual(['text-block:text-a1-0', 'streaming-text:text-a1-2']);
    expect(rowOf(committed, false)).toEqual(['text-block:text-a1-0', 'text-block:text-a1-2']);
  });
});

describe('useVirtualizedMessages design cards', () => {
  const result = { designId: 'd', version: 1, folder: 'f', title: 'Contacts', screens: [], decisions: [], check: { errors: 0 as const, warnings: [] }, journeys: [], previousVersion: null, changes: [] };
  const user: ChatMessage = { id: 'u1', role: 'user', content: 'design it', timestamp: 1 };
  const reply: ChatMessage = { id: 'a1', role: 'assistant', content: 'Opening the design chat.', timestamp: 2 };
  const next: ChatMessage = { id: 'u2', role: 'user', content: 'thanks', timestamp: 3 };

  function rows(messages: ChatMessage[], cards: DesignTranscriptCard[]): string[] {
    const { items } = useVirtualizedMessages({
      messages: ref(messages),
      compactMarkers: ref<CompactMarker[]>([]),
      cacheMissNotices: ref<CacheMissNotice[]>([]),
      compactionAbortedNotices: ref<CompactionAbortedNotice[]>([]),
      thinkingDroppedNotices: ref<ThinkingDroppedNotice[]>([]),
      designCards: ref(cards),
      streamingMessageId: ref<string | null>(null),
    });
    return items.value.map((item) => item.id);
  }

  it('puts each card right after the message it followed, and one that came first before every message', () => {
    const cards: DesignTranscriptCard[] = [
      { kind: 'brief', entryId: 'b', afterMessageId: null, afterTimestamp: 0, live: false, brief: { briefId: 'b1', text: 'x', reopened: false } },
      { kind: 'result', entryId: 'r', afterMessageId: 'a1', afterTimestamp: 2, live: true, result },
    ];
    expect(rows([user, reply, next], cards)).toEqual(['design-b', 'user-u1', 'text-a1-0', 'design-r', 'user-u2']);
    expect(rows([], cards)).toEqual(['design-b', 'design-r']);
  });

  it('shows a card at the end when the message it followed is the last one', () => {
    const cards: DesignTranscriptCard[] = [{ kind: 'result', entryId: 'r', afterMessageId: 'a1', afterTimestamp: 2, live: true, result }];
    expect(rows([user, reply], cards)).toEqual(['user-u1', 'text-a1-0', 'design-r']);
  });

  it('keeps a card whose message left the transcript after the nearest earlier message, never dropping it', () => {
    // The reply it followed was retracted (or a rewind, compaction, returned prompt or merged queue took it).
    const cards: DesignTranscriptCard[] = [{ kind: 'result', entryId: 'r', afterMessageId: 'gone', afterTimestamp: 2, live: true, result }];
    expect(rows([user, next], cards)).toEqual(['user-u1', 'design-r', 'user-u2']);
    expect(rows([next], cards)).toEqual(['design-r', 'user-u2']);
    expect(rows([user], cards)).toEqual(['user-u1', 'design-r']);
  });
});
