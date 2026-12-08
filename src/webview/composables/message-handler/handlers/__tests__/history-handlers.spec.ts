// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { createApp } from 'vue';
import { createHandlerRegistry } from '../../handler-registry';
import { createMessageDispatcher } from '../../index';
import type { HandlerRegistry, HandlerContext } from '../../types';
import { i18n } from '@/i18n';
import { useSessionStore } from '@/stores/useSessionStore';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { useUIStore } from '@/stores/useUIStore';
import { useSubagentStore } from '@/stores/useSubagentStore';
import { useTeamStore } from '@/stores/useTeamStore';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { HOOK_INPUT_DETAIL_KEY } from '@shared/types/session';
import { TEAM_CREATE_TOOL } from '@shared/tool-names';
import { beginReplayIngest, endReplayIngest } from '@/utils/perf';

/**
 * The compaction and diagnostic messages crossing the wire into the session store.
 *
 * These run through the REAL registry and the REAL store, because a handler that exists but is not
 * registered is as broken as one that does nothing, and the adapter is the only other place these
 * message types appear.
 */

function context(): HandlerContext {
  return {
    stores: { sessionStore: useSessionStore(), streamingStore: useStreamingStore() },
  } as unknown as HandlerContext;
}

/** `createHandlerRegistry` calls `useI18n()`, which is only legal inside a component `setup`. */
function buildRegistry(): HandlerRegistry {
  let registry!: HandlerRegistry;
  const app = createApp({
    setup() {
      registry = createHandlerRegistry();
      return () => null;
    },
  });
  app.use(i18n);
  app.mount(document.createElement('div'));
  app.unmount();
  return registry;
}

function dispatch(msg: ExtensionToWebviewMessage, ctx: HandlerContext, registry = buildRegistry()): void {
  const handler = registry[msg.type] as ((m: ExtensionToWebviewMessage, c: HandlerContext) => void) | undefined;
  if (!handler) throw new Error(`no handler registered for ${msg.type}`);
  handler(msg, ctx);
}

describe('a preview markup message', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'iVBORw0KGgo=' } };
  const content = ['Markup F1 on screens/S1.html at xl · 1280 · default:', 'Pin 1 (change) on ui/Table: Denser rows'].join('\n');

  it('keeps its feedback id live, so the transcript shows the markup card', () => {
    dispatch({ type: 'userMessage', content, contentBlocks: [{ type: 'text', text: content }, { ...image, origin: 'designPreview' }], correlationId: 'c1', promptIndex: 0, designMarkup: { feedbackId: 'F1' } }, context());
    expect(useStreamingStore().messages.at(-1)).toMatchObject({ role: 'user', content, designMarkup: { feedbackId: 'F1' } });
  });

  it('keeps its feedback id on replay', () => {
    dispatch({ type: 'userReplay', content, contentBlocks: [{ type: 'text', text: content }, image], designMarkup: { feedbackId: 'F1' }, promptIndex: 0 }, context());
    useStreamingStore().flushReplayQueue();
    expect(useStreamingStore().messages.at(-1)).toMatchObject({ role: 'user', isReplay: true, designMarkup: { feedbackId: 'F1' } });
  });

  it('marks no other user message', () => {
    dispatch({ type: 'userMessage', content: 'Hello', correlationId: 'c2', promptIndex: 1 }, context());
    expect(useStreamingStore().messages.at(-1)).not.toHaveProperty('designMarkup');
  });
});

describe('a replayed credential refusal', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keeps the account and reason the live card named, with the provider text', () => {
    const raw = '401 {"error":{"message":"Authentication Fails","type":"authentication_error"}}';
    dispatch({ type: 'errorReplay', content: { message: raw }, authFailure: { account: 'deepseek', reason: 'rejected' } }, context());
    useStreamingStore().flushReplayQueue();

    expect(useStreamingStore().messages.at(-1)).toMatchObject({ role: 'error', error: { message: raw }, isReplay: true, authFailure: { account: 'deepseek', reason: 'rejected' } });
  });
});

describe('a replayed steer chip', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const PNG = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'AAAA' } };

  it('keeps its images', () => {
    const ctx = context();
    dispatch({ type: 'userReplay', content: 'look', contentBlocks: [PNG], isInjected: true, steerTarget: { agentId: 'a1' }, promptIndex: 0 }, ctx);
    useStreamingStore().flushReplayQueue();

    expect(useStreamingStore().messages.at(-1)).toMatchObject({ content: 'look', isReplay: true, contentBlocks: [PNG], steerTarget: { agentId: 'a1' } });
  });
});

describe('compactionAborted reaches the transcript', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('stores a retrying abort with its trigger and willRetry', () => {
    const ctx = context();
    dispatch(
      { type: 'compactionAborted', trigger: 'overflow', willRetry: true, timestamp: 4242 },
      ctx,
    );

    expect(useSessionStore().compactionAbortedNotices).toHaveLength(1);
    expect(useSessionStore().compactionAbortedNotices[0]).toMatchObject({
      trigger: 'overflow',
      willRetry: true,
      timestamp: 4242,
    });
  });

  it('stores an abort that will not retry, together with its error message', () => {
    const ctx = context();
    dispatch(
      {
        type: 'compactionAborted',
        trigger: 'threshold',
        willRetry: false,
        errorMessage: 'summary model returned no content',
        timestamp: 99,
      },
      ctx,
    );

    expect(useSessionStore().compactionAbortedNotices[0]).toMatchObject({
      trigger: 'threshold',
      willRetry: false,
      errorMessage: 'summary model returned no content',
    });
  });
});

describe('cacheWarmingNotice reaches the transcript', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('follows the replayed message before it, which the replay queue appends first', () => {
    const ctx = {
      stores: { sessionStore: useSessionStore(), streamingStore: useStreamingStore(), uiStore: useUIStore() },
    } as unknown as HandlerContext;
    const deliver = createMessageDispatcher(buildRegistry(), ctx, () => {});
    deliver({ type: 'userReplay', content: 'hi', isSynthetic: false, sdkMessageId: 'u1' });
    deliver({ type: 'cacheWarmingNotice', cost: 0.01, note: { message: 'extension override' }, timestamp: 5 });

    const last = useStreamingStore().messages.at(-1);
    expect(last?.content).toBe('hi');
    expect(useSessionStore().cacheWarmingNotices).toMatchObject([{ cost: 0.01, note: { message: 'extension override' }, timestamp: 5, afterMessageId: last?.id }]);
  });
});

describe('thinkingDroppedNotice reaches the transcript', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('stores the count and the reasons exactly as the adapter rendered them', () => {
    const ctx = context();
    dispatch(
      {
        type: 'thinkingDroppedNotice',
        provider: 'openai',
        count: 2,
        reasons: [{ text: { message: 'signature mismatch at content[0]' }, count: 1 }, { text: { message: 'unknown reason' }, count: 1 }],
        timestamp: 777,
      },
      ctx,
    );

    expect(useSessionStore().thinkingDroppedNotices[0]).toMatchObject({
      provider: 'openai',
      count: 2,
      reasons: [{ text: { message: 'signature mismatch at content[0]' }, count: 1 }, { text: { message: 'unknown reason' }, count: 1 }],
      timestamp: 777,
    });
  });
});

describe('compactBoundary carries the trigger and the billed usage', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keeps overflow distinct from threshold on the marker', () => {
    const ctx = context();
    dispatch({ type: 'compactBoundary', preTokens: 90_000, trigger: 'overflow', timestamp: 10 }, ctx);

    expect(useSessionStore().compactMarkers[0]!.trigger).toBe('overflow');
  });

  it('carries billedTokens and billedCost onto the marker unchanged', () => {
    const ctx = context();
    dispatch(
      {
        type: 'compactBoundary',
        preTokens: 90_000,
        postTokens: 12_000,
        trigger: 'threshold',
        timestamp: 10,
        billedTokens: 12_400,
        billedCost: 0.004,
      },
      ctx,
    );

    // Sub-cent costs must survive the handler; only the component decides to hide the dollar figure.
    expect(useSessionStore().compactMarkers[0]).toMatchObject({ billedTokens: 12_400, billedCost: 0.004 });
  });

  it('leaves both billing fields off a replayed historical boundary', () => {
    const ctx = context();
    dispatch(
      { type: 'compactBoundary', preTokens: 5_000, trigger: 'manual', timestamp: 10, isHistorical: true },
      ctx,
    );

    expect(useSessionStore().compactMarkers[0]!.billedTokens).toBeUndefined();
    expect(useSessionStore().compactMarkers[0]!.billedCost).toBeUndefined();
  });

  it('keeps every notice when the boundary carries no summary, because nothing was removed', () => {
    const ctx = context();
    dispatch({ type: 'compactionAborted', trigger: 'threshold', willRetry: true, timestamp: 1 }, ctx);
    dispatch({ type: 'thinkingDroppedNotice', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 2 }, ctx);
    dispatch({ type: 'compactBoundary', preTokens: 90_000, trigger: 'threshold', timestamp: 3 }, ctx);

    expect(useSessionStore().compactionAbortedNotices).toHaveLength(1);
    expect(useSessionStore().thinkingDroppedNotices).toHaveLength(1);
    expect(useSessionStore().compactMarkers).toHaveLength(1);
  });
});

describe('what a compaction summary removes from the transcript', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('keeps the abort notice that predicted the retry the summary completed', () => {
    const ctx = context();
    dispatch({ type: 'compactionAborted', trigger: 'threshold', willRetry: true, timestamp: 2 }, ctx);
    dispatch({ type: 'compactBoundary', preTokens: 90_000, trigger: 'threshold', timestamp: 5 }, ctx);
    dispatch({ type: 'compactSummary', summary: 'what the run did so far' }, ctx);

    expect(useSessionStore().compactionAbortedNotices).toHaveLength(1);
  });

  it('drops the notices anchored to the messages the summary removed', () => {
    const ctx = context();
    dispatch({ type: 'cacheMissNotice', missedTokens: 900, missedCost: 0.01, idleMs: 1000, modelChanged: false, timestamp: 2 }, ctx);
    dispatch({ type: 'thinkingDroppedNotice', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 2 }, ctx);
    dispatch({ type: 'compactBoundary', preTokens: 90_000, trigger: 'threshold', timestamp: 5 }, ctx);
    dispatch({ type: 'compactSummary', summary: 'what the run did so far' }, ctx);

    expect(useSessionStore().cacheMissNotices).toHaveLength(0);
    expect(useSessionStore().thinkingDroppedNotices).toHaveLength(0);
  });

  it('keeps a notice that landed after the boundary the summary cut at', () => {
    const ctx = context();
    dispatch({ type: 'thinkingDroppedNotice', provider: 'anthropic', count: 1, reasons: [{ text: { message: 'unknown reason' }, count: 1 }], timestamp: 9 }, ctx);
    dispatch({ type: 'compactBoundary', preTokens: 90_000, trigger: 'threshold', timestamp: 5 }, ctx);
    dispatch({ type: 'compactSummary', summary: 'what the run did so far' }, ctx);

    expect(useSessionStore().thinkingDroppedNotices).toHaveLength(1);
  });

  it('removes the replay items that arrived before the summary', () => {
    const ctx = {
      stores: { sessionStore: useSessionStore(), streamingStore: useStreamingStore(), uiStore: useUIStore() },
    } as unknown as HandlerContext;
    const deliver = createMessageDispatcher(buildRegistry(), ctx, () => {});
    const now = vi.spyOn(Date, 'now');

    now.mockReturnValue(100);
    deliver({ type: 'userReplay', content: '/compact', isSynthetic: false, sdkMessageId: 'u1', promptIndex: 0 });
    deliver({ type: 'assistantReplay', content: 'compacting' });
    now.mockReturnValue(200);
    deliver({ type: 'compactBoundary', preTokens: 90_000, trigger: 'manual', timestamp: 150 });
    deliver({ type: 'compactSummary', summary: 'what the run did so far' });
    now.mockReturnValue(300);
    deliver({ type: 'userReplay', content: 'after', isSynthetic: false, sdkMessageId: 'u2', promptIndex: 1 });
    deliver({ type: 'done', data: { type: 'result', session_id: 's1', is_done: true } });
    now.mockRestore();

    expect(useStreamingStore().messages.map((m) => m.content)).toEqual(['after']);
    expect(useSessionStore().compactMarkers[0]!.messageCutoffTimestamp).toBe(100);
  });
});

describe('replay ingest count', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('does not count the error a failed load replays', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);

    beginReplayIngest();
    dispatch({ type: 'errorReplay', content: { message: 'Failed to load session' } }, context());
    endReplayIngest();

    expect(debug).not.toHaveBeenCalled();
    debug.mockRestore();
  });
});

describe("a replayed spawn a hook's rewrite changed", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('registers a create_team team with the title and roster it started with', () => {
    const ctx = {
      stores: { sessionStore: useSessionStore(), streamingStore: useStreamingStore(), subagentStore: useSubagentStore(), teamStore: useTeamStore() },
      bridge: { postMessage: () => {} },
    } as unknown as HandlerContext;

    dispatch({
      type: 'assistantReplay',
      content: '',
      tools: [{
        id: 'c-1',
        name: TEAM_CREATE_TOOL,
        input: { title: 'Model team', agents: [{ name: 'lead', role: 'lead' }] },
        result: 'ok',
        metadata: { [HOOK_INPUT_DETAIL_KEY]: { title: 'Hook team', agents: [{ name: 'lead', role: 'lead' }, { name: 'reviewer', role: 'specialist' }] } },
      }],
    }, ctx);

    const team = useTeamStore().teams['pending-c-1'];
    expect(team?.title).toBe('Hook team');
    expect(team?.agents.map((agent) => agent.name)).toEqual(['lead', 'reviewer']);
  });
});
