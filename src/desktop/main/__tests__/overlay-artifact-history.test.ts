import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ WebContentsView: vi.fn(), nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() }, protocol: {} }));

import { OVERLAY_CHANNELS, type OverlayRequest } from '../../preload/overlay-channels';
import { parseOverlayRequest, registerArtifactHistoryChannels, type ArtifactHistoryActions, type ArtifactHistoryOverlay } from '../overlay';

const TAB_ID = 'artifact-0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER_TAB = 'artifact-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const anchor = { x: 120, y: 40, width: 48, height: 22 };

describe('the artifactHistory request from the shell', () => {
  it('keeps a request with an artifact tab id and an anchor', () => {
    expect(parseOverlayRequest({ kind: 'artifactHistory', tabId: TAB_ID, anchor })).toEqual({ kind: 'artifactHistory', tabId: TAB_ID, anchor });
  });

  it('refuses another tab id shape, a bad anchor or an extra field', () => {
    for (const tabId of ['artifact-1', 'gallery-0f8fad5b-d9cb-469f-a165-70867728950e', `${TAB_ID}/..`, TAB_ID.toUpperCase(), 7]) {
      expect(parseOverlayRequest({ kind: 'artifactHistory', tabId, anchor })).toBeUndefined();
    }
    expect(parseOverlayRequest({ kind: 'artifactHistory', tabId: TAB_ID, anchor: { ...anchor, x: -1 } })).toBeUndefined();
    expect(parseOverlayRequest({ kind: 'artifactHistory', tabId: TAB_ID })).toBeUndefined();
    expect(parseOverlayRequest({ kind: 'artifactHistory', tabId: TAB_ID, anchor, folder: '/home/u/.damocles/artifacts' })).toBeUndefined();
  });
});

describe('the version history channels', () => {
  type Handler = (...args: unknown[]) => unknown;
  let handlers: Map<string, { isOpen: () => boolean; handler: Handler }>;
  let open: Extract<OverlayRequest, { kind: 'artifactHistory' }> | undefined;
  let actions: { [K in keyof ArtifactHistoryActions]: ReturnType<typeof vi.fn> };

  // what main answers the overlay: closed while no popover is open, else the handler's value
  async function call(channel: string, payload: unknown): Promise<unknown> {
    const entry = handlers.get(channel)!;
    return entry.isOpen() ? { ok: true, value: await entry.handler(payload) } : { ok: false, reason: 'closed' };
  }

  beforeEach(() => {
    handlers = new Map();
    open = { kind: 'artifactHistory', tabId: TAB_ID, anchor };
    actions = {
      historyOf: vi.fn(async () => ({ count: 1, oldest: 1, bytes: 10, rows: [] })),
      restoreVersion: vi.fn(async () => ({ version: 13 })),
      pruneVersions: vi.fn(async () => ({ deleted: 8, bytes: 768_000 })),
    };
    const overlay: ArtifactHistoryOverlay = {
      handleWhileOpen: (channel, isOpen, handler) => void handlers.set(channel, { isOpen, handler }),
      openRequestOf: () => open,
    };
    registerArtifactHistoryChannels(overlay, actions as unknown as ArtifactHistoryActions);
  });

  it('reads, restores and prunes for the tab the open popover shows', async () => {
    expect(await call(OVERLAY_CHANNELS.artifactHistory, { tabId: TAB_ID })).toEqual({ ok: true, value: { count: 1, oldest: 1, bytes: 10, rows: [] } });
    expect(await call(OVERLAY_CHANNELS.artifactRestore, { tabId: TAB_ID, version: 9 })).toEqual({ ok: true, value: { version: 13 } });
    expect(await call(OVERLAY_CHANNELS.artifactPrune, { tabId: TAB_ID, olderThan: 9 })).toEqual({ ok: true, value: { deleted: 8, bytes: 768_000 } });
    expect(actions.historyOf).toHaveBeenCalledWith(TAB_ID);
    expect(actions.restoreVersion).toHaveBeenCalledWith(TAB_ID, 9);
    expect(actions.pruneVersions).toHaveBeenCalledWith(TAB_ID, 9);
  });

  it('answers closed while no popover is open', async () => {
    open = undefined;
    expect(await call(OVERLAY_CHANNELS.artifactRestore, { tabId: TAB_ID, version: 9 })).toEqual({ ok: false, reason: 'closed' });
    expect(actions.restoreVersion).not.toHaveBeenCalled();
  });

  it('refuses another tab than the popover shows', async () => {
    await expect(call(OVERLAY_CHANNELS.artifactHistory, { tabId: OTHER_TAB })).rejects.toThrow('does not show');
    expect(actions.historyOf).not.toHaveBeenCalled();
  });

  it('refuses a version that is no whole number from 1, a missing or extra field, and a malformed tab id', async () => {
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '9', null, Number.NaN]) {
      await expect(call(OVERLAY_CHANNELS.artifactRestore, { tabId: TAB_ID, version })).rejects.toThrow('Malformed');
      await expect(call(OVERLAY_CHANNELS.artifactPrune, { tabId: TAB_ID, olderThan: version })).rejects.toThrow('Malformed');
    }
    await expect(call(OVERLAY_CHANNELS.artifactRestore, { tabId: TAB_ID })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.artifactRestore, { tabId: TAB_ID, version: 9, path: '/etc' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.artifactHistory, { tabId: '../x' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.artifactHistory, [TAB_ID])).rejects.toThrow('Malformed');
    expect(actions.restoreVersion).not.toHaveBeenCalled();
    expect(actions.pruneVersions).not.toHaveBeenCalled();
    expect(actions.historyOf).not.toHaveBeenCalled();
  });
});
