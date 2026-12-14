// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import App from '@/App.vue';
import EditorOverlayFrame from '@/components/editor/EditorOverlayFrame.vue';
import { i18n } from '@/i18n';
import { useTeamStore } from '@/stores/useTeamStore';
import type { ModalLayers } from '@shared/damocles-bridge';
import type { TeamAgent, TeamState } from '@shared/types/team';

// The desktop shell's chat gutter stacks one scrim per scrim the page reports (docs/invariants.md "Webview overlays"), so the
// real overlays must report what they paint: a member's overlay opened over its team's is two scrims, an opaque cover hides them.

// happy-dom has no font loading API; VirtualizedMessageList awaits `document.fonts.ready` on mount.
if (!('fonts' in document)) {
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true });
}

const TEAM_ID = 'team-1';
const AGENT_ID = 'agent-1';
const reports: ModalLayers[] = [];
const mounted: VueWrapper[] = [];

function agent(): TeamAgent {
  return {
    agentId: AGENT_ID, name: 'reader', role: 'specialist', description: 'reads the file', task: null, model: 'sonnet', profileId: null, attempt: 0,
    status: 'running', activeMs: 0, runningSince: 1, toolCount: 0, lastToolName: null, totalInputTokens: 0, totalOutputTokens: 0, cacheReadTokens: 0,
    cacheCreationTokens: 0, costUsd: 0, dollarBilled: true, effort: null, progressSummary: null, result: null, logFilePath: null,
  };
}

function team(): TeamState {
  return {
    teamId: TEAM_ID, toolUseId: 'toolu_1', title: 'Reading team', status: 'running', phase: 'working', agents: [agent()], messages: [], scratchpad: [],
    result: null, startTime: 1, endTime: null, totalToolCount: 0, runs: [],
  };
}

const painted = (): number => document.querySelectorAll('[data-testid="overlay-scrim"]').length;

beforeEach(() => {
  setActivePinia(createPinia());
  reports.length = 0;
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
    setModalLayers: (layers) => reports.push(layers),
    pathsForFiles: () => [],
    importBundle: () => undefined,
    exportArtifact: () => undefined,
    exportDesign: () => undefined,
  };
});

afterEach(() => {
  for (const wrapper of mounted.splice(0).reverse()) wrapper.unmount();
  delete (window as { damoclesBridge?: unknown }).damoclesBridge;
});

describe('the modal layers the chat page reports', () => {
  it('reports a member\'s overlay opened over its team\'s as the two scrims the page paints, and one again once it closes', async () => {
    mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: false, scrims: 0 });

    const store = useTeamStore();
    store.restoreTeamFromHistory(team());
    store.openOverlay(TEAM_ID);
    await vi.waitFor(() => expect(painted()).toBe(1));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: true, scrims: 1 });

    store.openAgentOverlay(AGENT_ID);
    await vi.waitFor(() => expect(painted()).toBe(2));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: true, scrims: 2 });

    store.closeAgentOverlay();
    await vi.waitFor(() => expect(painted()).toBe(1));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: true, scrims: 1 });

    store.closeOverlay();
    await vi.waitFor(() => expect(painted()).toBe(0));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: false, scrims: 0 });
  });

  it('reports no scrim beside the editor\'s overlay, which covers the page and every scrim under it', async () => {
    mounted.push(mount(App, { global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    const store = useTeamStore();
    store.restoreTeamFromHistory(team());
    store.openOverlay(TEAM_ID);
    await vi.waitFor(() => expect(painted()).toBe(1));

    mounted.push(mount(EditorOverlayFrame, { props: { title: 'notes.ts', closeTestId: 'editor-close' }, global: { plugins: [i18n] }, attachTo: document.body }));
    await flushPromises();
    expect(reports.at(-1)).toEqual({ open: true, scrims: 0 });
  });
});
