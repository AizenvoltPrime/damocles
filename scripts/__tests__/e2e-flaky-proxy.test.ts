import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delayLane, type LaneTarget } from '../../e2e/remote/support/flaky-proxy';

interface Recorder extends LaneTarget {
  readonly got: string[];
}

const recorder = (): Recorder => {
  const got: string[] = [];
  return { destroyed: false, got, write: (chunk) => got.push(chunk.toString()), end: () => got.push('<end>') };
};

describe('flaky proxy delay lane', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('forwards each chunk the delay late, at once when there is none', () => {
    const to = recorder();
    let delay = 0;
    const lane = delayLane(to, () => delay);
    lane(Buffer.from('a'));
    expect(to.got).toEqual(['a']);
    delay = 1600;
    lane(Buffer.from('b'));
    vi.advanceTimersByTime(1599);
    expect(to.got).toEqual(['a']);
    vi.advanceTimersByTime(1);
    expect(to.got).toEqual(['a', 'b']);
  });

  // an SSH stream whose bytes are reordered fails its MAC check, and ssh exits 255
  it('never forwards a chunk ahead of one that came earlier, when the delay shrinks or ends', () => {
    const to = recorder();
    let delay = 1600;
    const lane = delayLane(to, () => delay);
    lane(Buffer.from('a'));
    delay = 700;
    lane(Buffer.from('b'));
    delay = 0;
    lane(Buffer.from('c'));
    lane(null);
    expect(to.got).toEqual([]);
    vi.advanceTimersByTime(1600);
    expect(to.got).toEqual(['a', 'b', 'c', '<end>']);
    lane(Buffer.from('d'));
    expect(to.got).toEqual(['a', 'b', 'c', '<end>', 'd']);
  });

  it('drops what is due once its socket is gone', () => {
    const to = { ...recorder(), destroyed: true };
    delayLane(to, () => 0)(Buffer.from('a'));
    expect(to.got).toEqual([]);
  });
});
