import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { parse as parseJsonc } from 'jsonc-parser';
import { DEFAULT_MODELS } from '../../../../shared/types/constants';
import type { BuiltinModelsChange } from '../../../../shared/user-models';
import { loadPiAi } from '../../pi-loader';
import { builtinChangeErrors, builtinProvidersState } from '../builtin-models';
import { UserModelsStore } from '../definitions-store';
import { buildModelsExport } from '../import-export';
import { buildClientModelsSource } from '../relay';

const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const BUILTINS = new Set(['anthropic', 'openai', 'github-copilot', 'openrouter']);
const BROKEN = '{ "providers": ';
const made: string[] = [];

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setUp(providers: Record<string, unknown>, remote = false) {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-inferred-api-')));
  made.push(agentDir);
  const write = (value: unknown) => fs.writeFileSync(path.join(agentDir, 'models.json'), typeof value === 'string' ? value : JSON.stringify({ providers: value }));
  write(providers);
  const open = () => new UserModelsStore({
    agentDir,
    resourceRoot: process.cwd(),
    chatApis: () => CHAT_APIS,
    catalogModels: (provider) => (BUILTINS.has(provider) ? getBuiltinModels(provider as never) as { id: string; api: string }[] : []),
    ...(remote ? { remoteEngine: { builtinIds: () => BUILTINS } } : {}),
  });
  const store = open();
  const snapshotText = () => fs.readFileSync(store.snapshotPath, 'utf8');
  const apisOf = (config: unknown, provider: string) => {
    const models = (config as { providers: Record<string, { models: { id: string; api?: string }[] }> }).providers[provider]!.models;
    return Object.fromEntries(models.map((model) => [model.id, model.api]));
  };
  return {
    agentDir, store, open, write, snapshotText,
    snapshotApis: (provider: string) => apisOf(JSON.parse(snapshotText()), provider),
    fileApis: (provider: string) => apisOf(parseJsonc(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8')), provider),
    appliedApis: (provider: string) => apisOf(store.current!.config, provider),
  };
}

const extras = (...ids: string[]) => ({ models: ids.map((id) => ({ id })) });
const save = (store: UserModelsStore, provider: string, change: BuiltinModelsChange) =>
  store.changeBuiltin(provider, change, (extraIds) => builtinChangeErrors(change, { supports: { extras: true, overrides: true, route: true }, listedIds: new Set(), extraIds }));

describe('the API of a built-in provider\'s extra model that names none', () => {
  it('is the one every model of its family uses in pi\'s catalog of that provider, with a variant judged among its own', async () => {
    const { store, snapshotApis } = setUp({
      'github-copilot': extras('claude-opus-5.6', 'gpt-9', 'gemini-9', 'newcomer-1'),
      openrouter: extras('anthropic/claude-opus-9', '~anthropic/Claude-Opus-Newest', 'anthropic/claude-opus-9:batch', 'anthropic/claude-opus-9:unheard', 'openai/gpt-9'),
    });
    await store.applyModelsFile();
    expect(snapshotApis('github-copilot')).toEqual({ 'claude-opus-5.6': 'anthropic-messages', 'gpt-9': 'openai-responses', 'gemini-9': 'openai-completions', 'newcomer-1': undefined });
    expect(snapshotApis('openrouter')).toEqual({
      'anthropic/claude-opus-9': 'anthropic-messages', '~anthropic/Claude-Opus-Newest': 'anthropic-messages', 'anthropic/claude-opus-9:batch': 'openai-completions',
      'anthropic/claude-opus-9:unheard': undefined, 'openai/gpt-9': 'openai-completions',
    });
  });

  it('stays pi\'s own choice where the family uses several APIs or the id starts with no letter', async () => {
    const { store, open, agentDir } = setUp({ 'github-copilot': extras('gpt-9', '9-gpt') });
    const mixed = new UserModelsStore({ agentDir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, catalogModels: () => [{ id: 'gpt-1', api: 'openai-responses' }, { id: 'gpt-2', api: 'openai-completions' }, { id: '8-gpt', api: 'openai-responses' }] });
    await mixed.applyModelsFile();
    expect(fs.readFileSync(store.snapshotPath, 'utf8')).not.toContain('"api"');
    expect((await open().applyModelsFile()).changed).toBe(true);
  });

  // pi composes an id of its catalog from that entry, and an address of its own serves whatever its author set up there
  it.each([
    ['the model names an API', { models: [{ id: 'claude-opus-5.6', api: 'openai-completions' }] }],
    ['the provider\'s entry names one', { api: 'openai-completions', models: [{ id: 'claude-opus-5.6' }] }],
    ['pi\'s catalog lists the id', { models: [{ id: getBuiltinModels('github-copilot').find((model) => model.id.startsWith('claude'))!.id }] }],
    ['the model has an address of its own', { models: [{ id: 'claude-opus-5.6', baseUrl: 'https://gw.example.com/v1' }] }],
  ])('is not inferred when %s', async (_when, entry) => {
    const { store, snapshotText } = setUp({ 'github-copilot': entry });
    await store.applyModelsFile();
    expect(JSON.parse(snapshotText())).toEqual({ providers: { 'github-copilot': entry } });
  });

  it('is never inferred for a provider of the user\'s', async () => {
    const lab = { baseUrl: 'https://llm.example.com', models: [{ id: 'claude-opus-5.6', api: 'openai-completions' }, { id: 'claude-opus-5.5' }] };
    const { store, snapshotText } = setUp({ lab });
    await store.applyModelsFile();
    expect(JSON.parse(snapshotText())).toEqual({ providers: { lab } });
  });

  it('is inferred on a host too, whose snapshot drops a model\'s own address and infers nothing for it', async () => {
    const { store, snapshotText } = setUp({ openrouter: { baseUrl: 'https://gw.example.com/v1', models: [{ id: 'anthropic/claude-opus-9' }, { id: 'anthropic/claude-opus-9-own', baseUrl: 'https://own.example.com/v1' }] } }, true);
    await store.applyModelsFile();
    expect(JSON.parse(snapshotText())).toEqual({ providers: { openrouter: { models: [{ id: 'anthropic/claude-opus-9', api: 'anthropic-messages' }, { id: 'anthropic/claude-opus-9-own' }] } } });
  });

  it('composes in pi at the address of that API', async () => {
    const { store, agentDir } = setUp({ 'github-copilot': extras('claude-opus-5.6', 'gpt-9'), openrouter: extras('anthropic/claude-opus-9', 'anthropic/claude-opus-9:batch') });
    await store.applyModelsFile();
    const runtime = await ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: store.snapshotPath, refreshOnCreate: false });
    const composed = (provider: string, id: string) => {
      const { api, baseUrl } = runtime.getModel(provider, id)!;
      return { api, baseUrl };
    };
    expect(composed('github-copilot', 'claude-opus-5.6')).toEqual({ api: 'anthropic-messages', baseUrl: 'https://api.individual.githubcopilot.com' });
    expect(composed('github-copilot', 'gpt-9')).toEqual({ api: 'openai-responses', baseUrl: 'https://api.individual.githubcopilot.com' });
    expect(composed('openrouter', 'anthropic/claude-opus-9')).toEqual({ api: 'anthropic-messages', baseUrl: 'https://openrouter.ai/api' });
    expect(composed('openrouter', 'anthropic/claude-opus-9:batch')).toEqual({ api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1' });
  }, 60_000);
});

describe('an inferred API stays in the snapshot', () => {
  const stateOf = (store: UserModelsStore) => builtinProvidersState(store.current!, { catalog: DEFAULT_MODELS, baseModel: () => undefined, piModel: () => undefined, credential: () => ({ message: 'key' }), apiBases: () => undefined });

  it('never enters models.json through a later save, an export, the edit form or the relay to hosts', async () => {
    const { store, snapshotApis, fileApis } = setUp({ openrouter: extras('anthropic/claude-opus-9'), lab: { baseUrl: 'https://llm.example.com', api: 'openai-completions', models: [{ id: 'm' }] } });
    const applied = await store.applyModelsFile();
    expect(snapshotApis('openrouter')).toEqual({ 'anthropic/claude-opus-9': 'anthropic-messages' });
    const definition = stateOf(store).find((entry) => entry.provider === 'openrouter')!.extras[0]!.definition;
    expect(definition).toEqual({ id: 'anthropic/claude-opus-9' });
    const source = buildClientModelsSource(applied, { builtinIds: BUILTINS, builtinApi: () => 'openai-completions' });
    expect(source.builtinEntries.map((entry) => entry.models)).toEqual([[{ id: 'anthropic/claude-opus-9' }]]);
    expect(buildModelsExport(applied, { builtinIds: BUILTINS, extensionIds: new Set(), apiKeyStored: () => false }).text).not.toContain('anthropic-messages');

    await save(store, 'openrouter', { kind: 'saveExtra', previousId: 'anthropic/claude-opus-9', model: { ...definition, contextWindow: 1000 } });
    await save(store, 'openrouter', { kind: 'saveExtra', model: { id: 'anthropic/claude-sonnet-9' } });
    expect(fileApis('openrouter')).toEqual({ 'anthropic/claude-opus-9': undefined, 'anthropic/claude-sonnet-9': undefined });
    expect(snapshotApis('openrouter')).toEqual({ 'anthropic/claude-opus-9': 'anthropic-messages', 'anthropic/claude-sonnet-9': 'anthropic-messages' });
  });

  it('answers a repeated read with the same object and rewrites nothing', async () => {
    const { store, open, snapshotText } = setUp({ openrouter: extras('anthropic/claude-opus-9') });
    await store.applyModelsFile();
    const text = snapshotText();
    const settled = await store.applyModelsFile();
    expect(settled.changed).toBe(false);
    expect(await store.applyModelsFile()).toBe(settled);
    expect((await open().applyModelsFile()).changed).toBe(false);
    expect(snapshotText()).toBe(text);
  });

  it.each([['this computer\'s', false], ['a host\'s', true]])('reads %s last valid snapshot, kept while the file is broken, without it', async (_whose, remote) => {
    const { store, open, write, snapshotText } = setUp({ openrouter: { models: [{ id: 'anthropic/claude-opus-9' }, { id: 'anthropic/claude-opus-9-chat', api: 'openai-completions' }] } }, remote);
    const valid = await store.applyModelsFile();
    const text = snapshotText();
    write(BROKEN);
    for (const reader of [store, open()]) {
      const kept = await reader.applyModelsFile();
      expect(kept.fileError).toBeDefined();
      expect(kept.config).toEqual(valid.config);
    }
    expect(snapshotText()).toBe(text);
    expect(text).toContain('anthropic-messages');
  });
});
