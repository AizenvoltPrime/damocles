import { describe, expect, it, vi } from 'vitest';
import { windowsLinksRelay, WINDOWS_LINKS_REFUSED } from '../windows-links';

const asker = { hostId: 'h1', attachId: 'a'.repeat(32) };
const answer = { digest: 'f'.repeat(64), paths: ['a'] };

describe('windowsLinksRelay', () => {
  it('passes a WSL distribution\'s ask to this computer\'s core with the attach it arrived on, never its params', async () => {
    const sync = vi.fn(async () => answer);
    const release = vi.fn(async () => undefined);
    const relay = windowsLinksRelay({ hostKind: 'wsl', asker, sync, release });
    expect(await relay.windowsLinks({ drive: 'c', folder: 'proj', known: 'k', clientId: 'spoofed' } as never)).toBe(answer);
    expect(sync).toHaveBeenCalledWith(asker, { drive: 'c', folder: 'proj', known: 'k' });
    await relay.windowsLinksRelease({ drive: 'c', folder: 'proj' });
    expect(release).toHaveBeenCalledWith(asker, { drive: 'c', folder: 'proj' });
  });

  it('refuses an SSH host, a dev container, the loopback daemon and services with no attach', async () => {
    for (const [hostKind, attach] of [['ssh', asker], ['container', asker], [undefined, asker], ['wsl', undefined]] as const) {
      const sync = vi.fn(async () => answer);
      const relay = windowsLinksRelay({ hostKind, asker: attach, sync, release: vi.fn(async () => undefined) });
      await expect(relay.windowsLinks({ drive: 'c', folder: 'proj' })).rejects.toThrow(WINDOWS_LINKS_REFUSED);
      await expect(relay.windowsLinksRelease({ drive: 'c', folder: 'proj' })).rejects.toThrow(WINDOWS_LINKS_REFUSED);
      expect(sync).not.toHaveBeenCalled();
    }
  });
});
