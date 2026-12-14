// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import App from '@/App.vue';
import ArtifactBundleDrop from '@/components/artifacts/ArtifactBundleDrop.vue';
import ChatHeader from '@/components/chat-header/ChatHeader.vue';
import { i18n } from '@/i18n';
import { useDesignStore } from '@/stores/useDesignStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import type { DesignChatStateView } from '@shared/types/design';
import type { ToolGroupStatus } from '@shared/types/tools';

// happy-dom has no font loading API; VirtualizedMessageList awaits `document.fonts.ready` on mount.
if (!('fonts' in document)) {
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
}

const DESIGN: DesignChatStateView = {
  designId: 'd1', title: 'Design · Contacts', folder: 'C:\\work\\app\\.damocles\\designs\\d1', parentSessionId: 'parent-1', parentTitle: 'Contacts',
  status: 'draft', version: null, fidelity: 'interactive', ruleSet: 'full', enabled: true, superseded: false, supersededBy: null, decisions: [],
};

let app: VueWrapper | null = null;

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  window.damoclesBridge = {
    postMessage: () => undefined,
    onMessage: () => () => undefined,
    getState: () => undefined,
    setState: () => undefined,
    getHost: () => undefined,
    onHost: () => () => undefined,
    getHostNames: () => undefined,
    onHostNames: () => () => undefined,
    getOffline: () => undefined,
    hostAction: () => undefined,
    connectHost: async () => ({ ok: true }),
    getConnection: () => undefined,
    onConnection: () => () => undefined,
    allowYolo: async () => false,
    openForgePage: async () => 'opened' as const,
    queueAction: () => undefined,
    setModalLayers: () => undefined,
    pathsForFiles: () => [],
    importBundle: () => undefined,
    exportArtifact: () => undefined,
    exportDesign: () => undefined,
  };
});

afterEach(() => {
  app?.unmount();
  app = null;
  delete (window as { damoclesBridge?: unknown }).damoclesBridge;
  document.body.innerHTML = '';
});

async function mountApp(): Promise<VueWrapper> {
  app = mount(App, { global: { plugins: [i18n] }, attachTo: document.body });
  await flushPromises();
  useSettingsStore().setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, artifacts: true });
  return app;
}

function groups(artifacts: Omit<ToolGroupStatus, 'group'>, designEnabled: boolean): void {
  useSettingsStore().setToolsSnapshot({ groups: [{ group: 'artifacts', ...artifacts }, { group: 'design', enabled: designEnabled, available: true }], tools: [] });
}

describe('the chat\'s bundle drop target', () => {
  it('is there while the chat writes artifacts, or design mode is on in a chat that is no design chat, and never in a design chat', async () => {
    const wrapper = await mountApp();
    const shown = async () => {
      await flushPromises();
      return wrapper.findComponent(ArtifactBundleDrop).exists();
    };
    groups({ enabled: true, available: true }, false);
    expect(await shown()).toBe(true);
    groups({ enabled: false, available: true }, true);
    expect(await shown()).toBe(true);
    groups({ enabled: false, available: true }, false);
    expect(await shown()).toBe(false);

    useDesignStore().setState(DESIGN, null);
    groups({ enabled: true, available: false }, true);
    expect(await shown()).toBe(false);
  });
});

describe('the gallery\'s Ask for a dashboard', () => {
  it('puts the dashboard prompt in the composer', async () => {
    const wrapper = await mountApp();
    wrapper.findComponent(ChatHeader).vm.$emit('action', 'askForDashboard');
    await flushPromises();
    expect(wrapper.get('textarea').element.value).toBe('Make a dashboard of ');
  });
});
