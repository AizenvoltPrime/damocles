import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { createFakePlatform } from '../../__mocks__/fake-platform';

const steps = vi.hoisted(() => ({ order: [] as string[], fresh: undefined as unknown, shown: [] as unknown[] }));

vi.mock('../../core/private-home', () => ({ ensurePrivateDamoclesHome: async () => void steps.order.push('ensure') }));
vi.mock('../private-home-notice', () => ({
  PrivateHomeNotice: class {
    runRequested = async (): Promise<unknown> => {
      steps.order.push('requested fresh start');
      return steps.fresh;
    };
    show = async (fresh: unknown): Promise<void> => {
      steps.order.push('show');
      steps.shown.push(fresh);
    };
  },
}));
vi.mock('../../core/control-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/control-files')>()),
  followCredentialFoldersAtStart: async () => void steps.order.push('credential folders'),
}));
vi.mock('../../core/chat-panel', () => ({
  ChatPanelProvider: class {
    constructor() { steps.order.push('chat provider'); }
    getVoiceService(): unknown { return {}; }
    getPanelManager(): unknown { return { onAllPanelsClosed: () => undefined }; }
    getProjectRelocations(): unknown { return {}; }
    dispose(): Promise<void> { return Promise.resolve(); }
  },
  flushCoreWrites: () => Promise.resolve(),
}));
vi.mock('../platform', () => ({ createVsCodePlatform: () => createFakePlatform() }));
vi.mock('../panels/sidebar-view-provider', () => ({ SidebarViewProvider: class {} }));
vi.mock('../relocation-offer', () => ({ registerRelocationOffer: () => undefined }));
vi.mock('../voice/status-bar', () => ({ createVoiceStatusBarItem: () => ({ dispose: () => undefined }) }));
vi.mock('../../core/voice/auto-disable', () => ({ setupAutoDisable: () => undefined }));
vi.mock('../../core/config/legacy-settings-migrations', () => ({ runLegacySettingsMigrations: async () => undefined, movePreferApiKeyFlagsToSettings: async () => undefined }));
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

beforeEach(() => {
  steps.order = [];
  steps.shown = [];
  steps.fresh = undefined;
});

describe('activation and this computer\'s ~/.damocles', () => {
  it('makes the folder and runs a confirmed fresh start before anything opens it, and checks it once activated', async () => {
    await activate({ subscriptions: [] } as unknown as vscode.ExtensionContext);
    expect(steps.order).toEqual(['ensure', 'requested fresh start', 'credential folders', 'chat provider', 'show']);
    expect(steps.shown).toEqual([undefined]);
  });

  it('comes up after a fresh start that failed too, on a folder that exists, and shows its result', async () => {
    steps.fresh = { ok: false, code: 'quarantineFailed', params: {} };
    await activate({ subscriptions: [] } as unknown as vscode.ExtensionContext);
    expect(steps.order).toEqual(['ensure', 'requested fresh start', 'ensure', 'credential folders', 'chat provider', 'show']);
    expect(steps.shown).toEqual([steps.fresh]);
  });
});
