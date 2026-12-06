// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import type { ArtifactScreenshotDetails } from '@shared/artifact-check';
import type { ImageBlock } from '@shared/types/content';
import type { ToolCall, ToolResultOwner } from '@shared/types/session';
import { TOOL_ARTIFACT_SCREENSHOT, TOOL_OPEN_ARTIFACT } from '@shared/tool-names';
import { i18n } from '@/i18n';
import ToolCallRouter from '../../ToolCallRouter.vue';

const api = (globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }).acquireVsCodeApi();
interface Request { type: string; requestId: string; toolUseId: string; owner: ToolResultOwner }

const JPEG: ImageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } };
const DETAILS: ArtifactScreenshotDetails = { artifactId: 'chat-1.release-dashboard', title: 'Release dashboard', version: 2, widths: [{ width: 1280, cssHeight: 800, contentHeight: 2400 }] };

// The page's image cache outlives a test, so each test's calls have ids of their own.
let run = 0;
function call(name: string, over: Partial<ToolCall> = {}): ToolCall {
  return { id: `shot-${run}`, name, input: { artifact: 'Release dashboard' }, status: 'completed', ...over };
}

let posted: Request[] = [];
const mounted: VueWrapper[] = [];
function route(toolCall: ToolCall): VueWrapper {
  const wrapper = mount(ToolCallRouter, {
    props: { toolCall, toolUseId: toolCall.id, toolName: toolCall.name, message: { id: 'a1', role: 'assistant', content: '', timestamp: 1 } },
    global: { plugins: [i18n] },
  });
  mounted.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  run += 1;
  posted = [];
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
  vi.spyOn(api, 'postMessage').mockImplementation((message: unknown) => void posted.push(message as Request));
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
});

describe('the ArtifactScreenshot card', () => {
  it('fetches its images by imageCount and shows each with its size and version, sent to the agent', async () => {
    const wrapper = route(call(TOOL_ARTIFACT_SCREENSHOT, { metadata: { ...DETAILS }, imageCount: 1 }));
    const card = wrapper.get('[data-testid="artifact-tool-card"]');
    expect(card.text()).toContain('ArtifactScreenshot');
    expect(card.text()).toContain('Release dashboard');
    expect(posted).toEqual([{ type: 'requestToolResultImages', requestId: expect.any(String), toolUseId: `shot-${run}`, owner: { kind: 'session' } }]);

    window.dispatchEvent(new MessageEvent('message', { data: { type: 'toolResultImages', requestId: posted[0]!.requestId, images: [JPEG] } }));
    await nextTick();
    const shot = wrapper.get('[data-testid="artifact-screenshot"]');
    expect(shot.get('img').attributes('src')).toMatch(/^blob:/);
    expect(shot.get('[data-testid="tool-result-image-caption"]').text()).toBe('1280 × 800 · v2');
    expect(shot.get('button').attributes('aria-label')).toBe('Open image: 1280 × 800 · v2');
    expect(shot.text()).toContain('Sent to the agent');
  });

  it('leaves out the version an artifact did not have yet', () => {
    const { version: _version, ...unversioned } = DETAILS;
    const wrapper = route(call(TOOL_ARTIFACT_SCREENSHOT, { metadata: { ...unversioned }, imageCount: 1 }));
    expect(wrapper.find('[data-testid="tool-result-image-placeholder"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('1280 × 800');
    expect(wrapper.text()).not.toContain('· v');
  });

  it('asks for no image while the call runs, naming the artifact from its input', () => {
    const wrapper = route(call(TOOL_ARTIFACT_SCREENSHOT, { status: 'running' }));
    expect(wrapper.text()).toContain('Release dashboard');
    expect(wrapper.find('[data-testid="artifact-screenshot"]').exists()).toBe(false);
    expect(posted).toEqual([]);
  });
});

describe('the OpenArtifact card', () => {
  it('names the artifact it opened', () => {
    const wrapper = route(call(TOOL_OPEN_ARTIFACT, { input: { artifact: 'chat-1.release-dashboard' }, metadata: { artifactId: 'chat-1.release-dashboard', title: 'Release dashboard' } }));
    const card = wrapper.get('[data-testid="artifact-tool-card"]');
    expect(card.text()).toContain('OpenArtifact');
    expect(card.text()).toContain('Release dashboard');
    expect(card.text()).not.toContain('chat-1.release-dashboard');
  });
});
