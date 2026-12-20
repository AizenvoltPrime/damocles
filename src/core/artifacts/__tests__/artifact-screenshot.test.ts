import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { PiCodingAgentModule } from '../../pi-session/pi-loader';
import type { ArtifactPagesHost } from '../../../platform/artifact-pages';
import { ARTIFACT_CHECK_CLIENT_ABSENT, MAX_SCREENSHOT_WIDTHS, type ArtifactRenderRequest, type ArtifactStateSnapshot } from '../../../shared/artifact-check';
import { MAX_RENDER_WIDTH, MIN_RENDER_WIDTH } from '../../../shared/design-render';
import { englishText, l } from '../../../shared/localized-text';
import type { ArtifactInfo } from '../../../shared/types/artifacts';
import { artifactFolderOf, artifactIdOf } from '../artifact-paths';
import { createArtifactScreenshotTool, type ArtifactScreenshotDeps } from '../tools/artifact-screenshot';
import { createOpenArtifactTool } from '../tools/open-artifact';

const pi = { defineTool: (definition: unknown) => definition } as unknown as PiCodingAgentModule;
type Tool = {
  parameters: { properties: { widths: { maxItems: number; items: { minimum: number; maximum: number } } } };
  execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: { type: string; text?: string; data?: string; mimeType?: string }[]; details: unknown }>;
};

const CHAT = '0190a0b1-0000-7000-8000-000000000601';
const ARTIFACT = `${CHAT}.board`;
const INDEX = path.join(artifactFolderOf(ARTIFACT), 'index.html');

function setup(options: { model?: Partial<Model<Api>>; info?: ArtifactInfo | undefined; render?: ArtifactPagesHost['render'] } = {}) {
  const renders: { panelId: string; artifactId: string; request: ArtifactRenderRequest; state: ArtifactStateSnapshot }[] = [];
  const opened: string[] = [];
  const snapshots: string[] = [];
  const host = {
    render: options.render ?? (async (panelId: string, artifactId: string, request: ArtifactRenderRequest, state: ArtifactStateSnapshot) => {
      renders.push({ panelId, artifactId, request, state });
      return { image: new Uint8Array([0xff, 0xd8, request.width % 256]), cssWidth: request.width, cssHeight: 800, contentHeight: 2400 };
    }),
  } as unknown as ArtifactPagesHost;
  const deps: ArtifactScreenshotDeps = {
    artifacts: {
      artifactNamed: (named) => artifactIdOf(named, CHAT, '/project'),
      info: async (artifactId) => (artifactId === ARTIFACT ? ('info' in options ? options.info : { title: 'Board', path: INDEX }) : undefined),
      openTab: async (artifactId) => {
        opened.push(artifactId);
        return undefined;
      },
      stateSnapshot: async (artifactId) => {
        snapshots.push(artifactId);
        return [['rows', '["a"]']];
      },
    },
    host: () => host,
    panelId: () => 'panel-1',
  };
  const model = { input: ['text', 'image'], inputLimits: { images: { maxPerRequest: 3 } }, ...options.model } as Model<Api>;
  const tool = createArtifactScreenshotTool(pi, deps) as unknown as Tool;
  // pi hands each call the context of the session that runs it, whose model the images are sized for
  const screenshot: Tool = { ...tool, execute: (id, params, signal) => tool.execute(id, params, signal, undefined, { model }) };
  return { renders, opened, snapshots, tool, screenshot, open: createOpenArtifactTool(pi, deps) as unknown as Tool };
}

describe('ArtifactScreenshot', () => {
  it('takes widths of 320 to 2560 px, at most four', () => {
    const { widths } = setup().screenshot.parameters.properties;
    expect([widths.items.minimum, widths.items.maximum, widths.maxItems]).toEqual([MIN_RENDER_WIDTH, MAX_RENDER_WIDTH, MAX_SCREENSHOT_WIDTHS]);
    expect([MIN_RENDER_WIDTH, MAX_RENDER_WIDTH, MAX_SCREENSHOT_WIDTHS]).toEqual([320, 2560, 4]);
  });

  it('renders each width once, in the app the chat names, and returns one JPEG per width with the card details', async () => {
    const { renders, screenshot } = setup();
    const result = await screenshot.execute('c1', { artifact: INDEX, widths: [1280, 390, 1280] });
    expect(renders.map((render) => [render.panelId, render.artifactId, render.request.width])).toEqual([['panel-1', ARTIFACT, 390], ['panel-1', ARTIFACT, 1280]]);
    expect(result.content.filter((block) => block.type === 'image').map((block) => block.mimeType)).toEqual(['image/jpeg', 'image/jpeg']);
    expect(result.details).toEqual({ artifactId: ARTIFACT, title: 'Board', widths: [{ width: 390, cssHeight: 800, contentHeight: 2400 }, { width: 1280, cssHeight: 800, contentHeight: 2400 }] });
  });

  it('reads the saved state once and sends it with every width', async () => {
    const { renders, snapshots, screenshot } = setup();
    await screenshot.execute('c1', { artifact: INDEX, widths: [390, 1280] });
    expect(snapshots).toEqual([ARTIFACT]);
    expect(renders.map((render) => render.state)).toEqual([[['rows', '["a"]']], [['rows', '["a"]']]]);
  });

  it('names the artifact by its name, its id or its folder too, and renders 1280 px when no width is named', async () => {
    const { renders, screenshot } = setup();
    await screenshot.execute('c1', { artifact: ARTIFACT });
    await screenshot.execute('c2', { artifact: path.dirname(INDEX) });
    await screenshot.execute('c3', { artifact: 'board' });
    expect(renders.map((render) => [render.artifactId, render.request.width])).toEqual(Array(3).fill([ARTIFACT, 1280]));
  });

  it('returns no more images than the model keeps from one result, and none to a model that reads none', async () => {
    const { renders, screenshot } = setup({ model: { inputLimits: { images: { maxPerRequest: 2 } } } as Partial<Model<Api>> });
    await expect(screenshot.execute('c1', { artifact: INDEX, widths: [320, 768, 1280] })).rejects.toThrow('over the 2 one call returns; name at most 2 widths');
    const blind = setup({ model: { input: ['text'] } as Partial<Model<Api>> });
    await expect(blind.screenshot.execute('c1', { artifact: INDEX })).rejects.toThrow('reads no images');
    expect([...renders, ...blind.renders]).toEqual([]);
  });

  it("sizes a call for the model of the session that runs it, read from pi's tool context", async () => {
    const { renders, tool } = setup();
    const of = (maxPerRequest: number) => ({ model: { input: ['text', 'image'], inputLimits: { images: { maxPerRequest } } } });
    await expect(tool.execute('c1', { artifact: INDEX, widths: [390, 1280] }, undefined, undefined, of(1))).rejects.toThrow('over the 1 one call returns');
    expect((await tool.execute('c2', { artifact: INDEX, widths: [390, 1280] }, undefined, undefined, of(2))).details).toMatchObject({ widths: [{ width: 390 }, { width: 1280 }] });
    await expect(tool.execute('c3', { artifact: INDEX }, undefined, undefined, { model: undefined })).rejects.toThrow('reads no images');
    expect(renders.map((render) => render.request.width)).toEqual([390, 1280]);
  });

  it('renders nothing of an artifact the chat may not open', async () => {
    const { renders, screenshot } = setup({ info: undefined });
    await expect(screenshot.execute('c1', { artifact: INDEX })).rejects.toThrow('is not an artifact this chat may open');
    await expect(screenshot.execute('c2', { artifact: '/project/notes.html' })).rejects.toThrow('is not an artifact this chat may open');
    expect(renders).toEqual([]);
  });

  it('says so when no attached app loads artifacts', async () => {
    const { screenshot } = setup({ render: async () => { throw new Error(ARTIFACT_CHECK_CLIENT_ABSENT); } });
    await expect(screenshot.execute('c1', { artifact: INDEX })).rejects.toThrow('No Damocles app that loads artifacts is attached');
  });
});

describe('OpenArtifact', () => {
  it('opens the tab of an artifact the chat may open, and refuses one it may not', async () => {
    const { opened, open } = setup();
    expect((await open.execute('o1', { artifact: INDEX })).details).toEqual({ artifactId: ARTIFACT, title: 'Board' });
    expect(opened).toEqual([ARTIFACT]);
    const refused = setup({ info: undefined });
    await expect(refused.open.execute('o2', { artifact: INDEX })).rejects.toThrow('is not an artifact this chat may open');
    expect(refused.opened).toEqual([]);
  });

  it('passes on the tab\'s own refusal', async () => {
    const tool = createOpenArtifactTool(pi, {
      artifacts: { artifactNamed: () => ARTIFACT, info: async () => ({ title: 'Board', path: INDEX }), openTab: async () => l('This chat cannot open that artifact.') },
    }) as unknown as Tool;
    await expect(tool.execute('o3', { artifact: INDEX })).rejects.toThrow(englishText(l('This chat cannot open that artifact.')));
  });
});
