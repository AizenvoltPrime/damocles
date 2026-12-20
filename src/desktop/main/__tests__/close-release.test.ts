import { describe, expect, it, vi } from 'vitest';
import { CloseRelease } from '../close-release';

function harness(answers: { terminals?: boolean[]; editors?: boolean[]; settings?: boolean[]; remote?: Array<'act' | 'cancel'> } = {}, keepQueued?: () => Promise<void>) {
  const events: string[] = [];
  const asked: boolean[] = [];
  const kept: string[] = [];
  const lines: string[] = [];
  const release = new CloseRelease({
    keepQueued: keepQueued ?? (async () => {
      kept.push(events.at(-1) ?? 'nothing asked');
    }),
    keepQueuedMs: 3_000,
    flushDrafts: async () => {
      kept.push('drafts written');
    },
    log: (line) => lines.push(line),
    remote: async (unattended) => {
      asked.push(unattended);
      events.push('remote asked');
      if ((answers.remote?.shift() ?? 'act') === 'cancel') return undefined;
      return async () => {
        events.push('remote acted');
      };
    },
    terminals: async () => {
      events.push('terminals asked');
      return answers.terminals?.shift() ?? true;
    },
    editors: async () => {
      events.push('editors asked');
      return answers.editors?.shift() ?? true;
    },
    settings: async () => {
      events.push('settings asked');
      return answers.settings?.shift() ?? true;
    },
  });
  return { release, events, asked, kept, lines };
}

describe('a close\'s questions', () => {
  it('keeps the local chats\' queued messages only once the close goes on, after every question and the remote answer', async () => {
    const { release, kept } = harness({ editors: [false, true] });
    expect(await release.release()).toBe(false);
    expect(kept).toEqual([]);
    expect(await release.release()).toBe(true);
    expect(kept).toEqual(['remote acted', 'drafts written']);
  });

  it('waits for a core that never answers at most its bound, then writes the drafts and goes on', async () => {
    vi.useFakeTimers();
    try {
      const { release, kept, lines } = harness({}, () => new Promise(() => undefined));
      const closing = release.release();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await closing).toBe(true);
      expect(kept).toEqual(['drafts written']);
      expect(lines).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends at the terminals\' Cancel, asking nothing later, leaving the agents and the drafts untouched, and asks the terminals again next time', async () => {
    const { release, events, kept } = harness({ terminals: [false, true] });
    expect(await release.release()).toBe(false);
    expect(events).toEqual(['remote asked', 'terminals asked']);
    expect(kept).toEqual([]);
    expect(release.terminalsAgreed).toBe(false);
    events.length = 0;
    expect(await release.release()).toBe(true);
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked', 'editors asked', 'remote acted']);
    expect(release.terminalsAgreed).toBe(true);
  });

  it("asks remote agents, terminals, the Settings page's unsaved edits, then editors, and acts on the remote answer only once all passed", async () => {
    const { release, events } = harness();
    expect(await release.release()).toBe(true);
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked', 'editors asked', 'remote acted']);
  });

  it('leaves the agents untouched when the editors\' question is cancelled, and asks again next time', async () => {
    const { release, events } = harness({ editors: [false, true] });
    expect(await release.release()).toBe(false);
    expect(events).not.toContain('remote acted');
    expect(release.terminalsAgreed).toBe(false);
    events.length = 0;
    expect(await release.release()).toBe(true);
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked', 'editors asked', 'remote acted']);
  });

  it('asks nothing twice within one close: the window\'s own close event passes at once', async () => {
    const { release, events } = harness();
    await release.release();
    events.length = 0;
    expect(await release.release()).toBe(true);
    expect(events).toEqual(['settings asked', 'editors asked']);
  });

  // macOS keeps the app after a window close; the next quit must ask about the agents again
  it('asks the remote question again after a window opened again', async () => {
    const { release, events } = harness();
    await release.release();
    release.windowOpened();
    events.length = 0;
    await release.release();
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked', 'editors asked', 'remote acted']);
  });

  it('keeps the runs unasked for an OS shutdown or an update\'s quit only until that quit is cancelled', async () => {
    const { release, asked } = harness({ editors: [false, true] });
    release.keepRunsWithoutAsking();
    expect(await release.release()).toBe(false);
    expect(await release.release()).toBe(true);
    expect(asked).toEqual([true, false]);
  });

  // an editors' answer holds through a cancel, so a later cancel would let the next close skip editors edited meanwhile
  it('asks about the Settings page before the editors, and leaves the agents and the editors unasked when it keeps its edits', async () => {
    const { release, events } = harness({ settings: [false, true] });
    expect(await release.release()).toBe(false);
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked']);
    events.length = 0;
    expect(await release.release()).toBe(true);
    expect(events).toEqual(['remote asked', 'terminals asked', 'settings asked', 'editors asked', 'remote acted']);
  });

  it('ends at the remote question\'s Cancel, asking nothing more', async () => {
    const { release, events } = harness({ remote: ['cancel'] });
    expect(await release.release()).toBe(false);
    expect(events).toEqual(['remote asked']);
  });
});
