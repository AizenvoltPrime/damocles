import { describe, expect, it, vi } from 'vitest';
import type { ArtifactFixAnswer } from '../../../../shared/artifact-check';
import { ArtifactConsole, consoleLine, keptConsoleError, missingAssetLine } from '../artifact-console';

const chat = { panelId: 'chat-1', authority: 'local' };
const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard';

function setUp(fixWithAgent: (lines: readonly string[]) => Promise<ArtifactFixAnswer> = async () => ({ sent: 'prompt' })) {
  const changed = vi.fn();
  const refused = vi.fn();
  const sent: (readonly string[])[] = [];
  const held = new ArtifactConsole({
    fixWithAgent: (_chat, _artifactId, lines) => {
      sent.push(lines);
      return fixWithAgent(lines);
    },
    refused,
    changed,
  });
  held.loaded('tab-1');
  return { held, changed, refused, sent };
}

describe('the lines of a page error', () => {
  it("escape the page's controls and cut at 500 without scanning the rest", () => {
    expect(consoleLine('a\u0000b\u2067c')).toBe('a\\u{0}b\\u{2067}c');
    expect(consoleLine('z'.repeat(1_000_000))).toHaveLength(500);
  });

  it("name a missing asset by its path, never the view's token, and drop Chromium's pathless 404 line", () => {
    expect(missingAssetLine(new URL('damocles-artifact://0123456789abcdef0123456789abcdef/assets/img/logo.png'))).toBe('Failed to load assets/img/logo.png: not found (404)');
    // decoded once, as the scheme's handler reads it; a path it refuses stays as the page asked for it
    expect(missingAssetLine(new URL('damocles-artifact://t/assets/caf%C3%A9%2520.png'))).toBe('Failed to load assets/café%20.png: not found (404)');
    expect(missingAssetLine(new URL('damocles-artifact://t/assets/%E0%A4%A.png'))).toBe('Failed to load assets/%E0%A4%A.png: not found (404)');
    expect(keptConsoleError('Failed to load resource: the server responded with a status of 404 (Not Found)')).toBe(false);
    expect(keptConsoleError('Failed to load resource: net::ERR_BLOCKED_BY_CLIENT')).toBe(true);
  });
});

describe('ArtifactConsole', () => {
  it('holds nothing for a tab whose page has not loaded yet', () => {
    const { held, changed } = setUp();
    held.error('tab-2', 'Uncaught Error: early');
    expect(held.errorsOf('tab-2')).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    held.loaded('tab-2');
    held.missing('tab-2', new URL('damocles-artifact://t/assets/app.js'));
    expect(held.errorsOf('tab-2')?.lines).toEqual(['Failed to load assets/app.js: not found (404)']);
    expect(changed).toHaveBeenCalledWith('tab-2');
  });

  it('keeps the lines a Dismiss took while Fix with agent was sending out of the bar, and the ones after it in', async () => {
    let answer = (): void => undefined;
    const { held } = setUp(() => new Promise((resolve) => (answer = () => resolve({ sent: 'prompt' }))));
    held.error('tab-1', 'first');
    const fixing = held.fix('tab-1', chat, ARTIFACT);
    held.dismiss('tab-1');
    held.error('tab-1', 'second');
    answer();
    await fixing;
    expect(held.errorsOf('tab-1')?.lines).toEqual(['second']);
  });

  it('sends nothing for a tab with no lines, and forgets a dropped tab', async () => {
    const { held, sent } = setUp();
    await held.fix('tab-1', chat, ARTIFACT);
    expect(sent).toEqual([]);
    held.error('tab-1', 'boom');
    held.drop('tab-1');
    expect(held.errorsOf('tab-1')).toBeUndefined();
    held.error('tab-1', 'after the drop, before a load');
    expect(held.errorsOf('tab-1')).toBeUndefined();
  });

  it('keeps the lines when the send fails', async () => {
    const { held } = setUp(async () => {
      throw new Error('The host chat is not loaded');
    });
    held.error('tab-1', 'boom');
    await expect(held.fix('tab-1', chat, ARTIFACT)).rejects.toThrow('not loaded');
    expect(held.errorsOf('tab-1')?.lines).toEqual(['boom']);
  });
});
