import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { createFakePlatform, type FakePlatform } from '../../__mocks__/fake-platform';

const host = vi.hoisted(() => ({ platform: undefined as FakePlatform | undefined, indexRemovals: 0 }));

vi.mock('../../core/chat-panel', () => ({
  ChatPanelProvider: class {
    getVoiceService(): unknown { return {}; }
    getPanelManager(): unknown { return { onAllPanelsClosed: () => undefined }; }
    getProjectRelocations(): unknown { return {}; }
    dispose(): Promise<void> { return Promise.resolve(); }
  },
  flushCoreWrites: () => Promise.resolve(),
}));
vi.mock('../../core/compass-index-removal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/compass-index-removal')>()),
  removeCompassIndex: async () => void host.indexRemovals++,
}));
vi.mock('../../core/pi-session/checkpoints', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/pi-session/checkpoints')>()),
  runCheckpointMaintenance: async () => undefined,
}));
vi.mock('../platform', () => ({ createVsCodePlatform: () => host.platform }));
vi.mock('../panels/sidebar-view-provider', () => ({ SidebarViewProvider: class {} }));
// this computer's folder has its own tests (private-home-notice.test.ts, activate-private-home.test.ts)
vi.mock('../../core/private-home', () => ({ ensurePrivateDamoclesHome: async () => undefined }));
vi.mock('../private-home-notice', () => ({ PrivateHomeNotice: class { runRequested = async () => undefined; show = async () => undefined; } }));
vi.mock('../relocation-offer', () => ({ registerRelocationOffer: () => undefined }));
vi.mock('../voice/status-bar', () => ({ createVoiceStatusBarItem: () => ({ dispose: () => undefined }) }));
vi.mock('../../core/voice/auto-disable', () => ({ setupAutoDisable: () => undefined }));
vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode')>();
  return {
    ...actual,
    window: {
      ...actual.window,
      registerWebviewViewProvider: () => ({ dispose: () => undefined }),
      registerWebviewPanelSerializer: () => ({ dispose: () => undefined }),
    },
  };
});

import { activate } from '../extension';

/** Whether activation finishes before a wall-clock bound far below any keyring read's. */
async function activatesPromptly(): Promise<boolean> {
  const bound = new Promise<'wedged'>((resolve) => setTimeout(() => resolve('wedged'), 1_000));
  return (await Promise.race([activate({ subscriptions: [] } as unknown as vscode.ExtensionContext).then(() => 'activated' as const), bound])) === 'activated';
}

describe('activate', () => {
  it('comes up while the keyring never answers', async () => {
    const platform = createFakePlatform();
    const never = (): Promise<never> => new Promise<never>(() => undefined);
    vi.spyOn(platform.secrets, 'get').mockImplementation(never);
    vi.spyOn(platform.secrets, 'delete').mockImplementation(never);
    host.platform = platform;
    expect(await activatesPromptly()).toBe(true);
  });

  it('removes the old Compass index once, 20 seconds after activation', async () => {
    host.platform = createFakePlatform();
    host.indexRemovals = 0;
    vi.useFakeTimers();
    try {
      await activate({ subscriptions: [] } as unknown as vscode.ExtensionContext);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(host.indexRemovals).toBe(0);
      await vi.advanceTimersByTimeAsync(1 + 48 * 60 * 60 * 1000);
      expect(host.indexRemovals).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes nothing once the extension is deactivated first', async () => {
    host.platform = createFakePlatform();
    host.indexRemovals = 0;
    const subscriptions: { dispose(): unknown }[] = [];
    vi.useFakeTimers();
    try {
      await activate({ subscriptions } as unknown as vscode.ExtensionContext);
      for (const subscription of subscriptions) subscription.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(host.indexRemovals).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves an enabled StepFun Explore to Step 5 Preview when the StepFun key is stored', async () => {
    host.platform = createFakePlatform({
      settings: { user: { 'damocles.explore.enabled': true, 'damocles.explore.provider': 'stepfun' } },
      secrets: { 'damocles.explore.apiKey.stepfun': 'sk-step' },
    });
    expect(await activatesPromptly()).toBe(true);
    expect(host.platform.settings.inspect('damocles.explore.model')).toStrictEqual({ userValue: 'step-5-preview' });
  });
});
