import { beforeAll, describe, expect, it } from 'vitest';
import type { Api, Model, Provider } from '@earendil-works/pi-ai';
import { loadPiAi } from '../../pi-loader';
import { escapeControlText } from '../endpoint-executor';
import { extensionModelInfos, extensionProviderRows, type ExtensionInputs } from '../pi-providers';

const PROVIDER = 'Router \u202Eexe.txt';
const PACKAGE = 'pi-\u200Brouter';
const MODEL = 'Coder \u{1F468}\u200D\u{1F52C}\tv2';

const model = { provider: 'pkg-router', id: 'coder', name: MODEL, api: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 } as unknown as Model<Api>;
const runtime = {
  getProviders: () => [{ id: 'pkg-router', name: PROVIDER } as unknown as Provider],
  getModels: () => [model],
  getPhysicalModel: () => model,
} as unknown as Parameters<typeof extensionProviderRows>[0];
const inputs: ExtensionInputs = { builtinIds: new Set(), modelsJsonIds: new Set(), packageOf: () => PACKAGE };

// a pi package names its provider and models, so Settings and the picker show its text escaped, as a user model's
describe('the names an installed pi package gives', () => {
  beforeAll(async () => {
    if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
  }, 60_000);

  it('are escaped in its Settings row', () => {
    const [row] = extensionProviderRows(runtime, inputs);
    expect(row).toMatchObject({ name: escapeControlText(PROVIDER), packageName: escapeControlText(PACKAGE) });
    expect(row!.models[0]!.name).toBe(escapeControlText(MODEL));
    expect(escapeControlText(PROVIDER)).not.toBe(PROVIDER);
  });

  it('are escaped once in the picker', () => {
    const [info] = extensionModelInfos(runtime, inputs);
    expect(info).toMatchObject({ displayName: escapeControlText(MODEL), origin: { kind: 'extension', providerName: escapeControlText(PROVIDER), packageName: escapeControlText(PACKAGE) } });
  });
});
