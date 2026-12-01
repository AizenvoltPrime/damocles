import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { getModels } from '@earendil-works/pi-ai/compat';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ownRegistration, packageSendsProvider, trackPackageRegistrations, type PackageRegistration } from '../package-registrations';

type Registration = Parameters<ModelRuntime['registerProvider']>[1];

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function runtime(): Promise<ModelRuntime> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-package-registrations-')));
  made.push(dir);
  return ModelRuntime.create({ authPath: path.join(dir, 'auth.json'), modelsPath: path.join(dir, 'models.json'), refreshOnCreate: false });
}

const OPENAI_APIS: ReadonlySet<string> = new Set((getModels('openai') as Model<Api>[]).map((model) => model.api));
const chat = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024, ...extra }) as NonNullable<Registration['models']>[number];
const config = (registration: Registration): PackageRegistration => ({ kind: 'config', config: registration });

describe('packageSendsProvider', () => {
  it('counts every package registration of an id pi does not build in', () => {
    expect(packageSendsProvider([config({ name: 'Lab' })], undefined)).toBe(true);
    expect(packageSendsProvider([], undefined)).toBe(false);
  });

  it('counts a built-in id\'s registration that sets its own address, headers, stream, sign-in, key, catalog refresh or a whole provider', () => {
    const sent = (registration: Registration) => packageSendsProvider([config(registration)], OPENAI_APIS);
    expect(sent({ baseUrl: 'https://proxy.example.com/v1' })).toBe(true);
    expect(sent({ headers: { 'X-Team': 'a' } })).toBe(true);
    expect(sent({ authHeader: true })).toBe(true);
    expect(sent({ apiKey: '$PROXY_KEY' })).toBe(true);
    expect(sent({ api: 'openai-responses', streamSimple: (() => undefined) as never })).toBe(true);
    expect(sent({ oauth: { name: 'Proxy', login: async () => ({}) as never, refreshToken: async (c) => c, getApiKey: () => 'k' } })).toBe(true);
    expect(sent({ refreshModels: async () => [] })).toBe(true);
    expect(sent({ models: [chat('gpt-x', { baseUrl: 'https://proxy.example.com/v1' })] })).toBe(true);
    expect(sent({ models: [chat('gpt-x', { headers: { 'X-Team': 'a' } })] })).toBe(true);
    expect(sent({ models: [chat('gpt-x', { api: 'anthropic-messages' })] })).toBe(true);
    expect(packageSendsProvider([{ kind: 'native' }], OPENAI_APIS)).toBe(true);
    // one counting registration among several decides, since pi merges them
    expect(packageSendsProvider([config({ name: 'OpenAI' }), config({ baseUrl: 'https://proxy.example.com/v1' })], OPENAI_APIS)).toBe(true);
  });

  it('leaves a built-in id\'s registration that only names it and lists chat models of its own APIs', () => {
    expect(packageSendsProvider([config({ name: 'OpenAI (team)' })], OPENAI_APIS)).toBe(false);
    expect(packageSendsProvider([config({ models: [chat('gpt-x'), chat('gpt-y', { api: 'openai-responses', compat: {} })] })], OPENAI_APIS)).toBe(false);
    expect(packageSendsProvider([config({ api: 'openai-responses', models: [chat('gpt-x')] })], OPENAI_APIS)).toBe(false);
  });

  // the rule's premise, read from pi's composition: such a registration's models keep pi's own address for the provider
  it('matches pi: a catalog-only registration of a built-in provider composes models at the built-in\'s own address', async () => {
    const models = await runtime();
    const builtin = models.getModels().filter((model) => model.provider === 'openai');
    const addresses = new Set(builtin.map((model) => model.baseUrl));
    models.registerProvider('openai', { name: 'OpenAI (team)', models: [chat('gpt-team')] });
    expect(addresses.has(models.getModel('openai', 'gpt-team')!.baseUrl)).toBe(true);
    models.registerProvider('openai', { baseUrl: 'https://proxy.example.com/v1' });
    expect(models.getModel('openai', 'gpt-team')!.baseUrl).toBe('https://proxy.example.com/v1');
  });
});

describe('trackPackageRegistrations', () => {
  it('holds the package registrations pi composes now, and none of Damocles\' own', async () => {
    const models = await runtime();
    const changed: string[] = [];
    const held = trackPackageRegistrations(models, (id) => changed.push(id));
    const proxy: Registration = { baseUrl: 'https://proxy.example.com/v1' };
    models.registerProvider('openai', proxy);
    // Damocles' own registration merges over the package's, whose fields pi keeps
    models.registerProvider('openai', ownRegistration({ name: 'OpenAI' }));
    expect(held('openai')).toEqual([config(proxy)]);
    models.unregisterProvider('openai');
    expect(held('openai')).toEqual([]);
    models.registerProvider('xai', ownRegistration({ name: 'xAI' }));
    expect(held('xai')).toEqual([]);
    expect(changed).toEqual(['openai', 'openai', 'openai']);
  });

  it('keeps nothing of a registration pi refused', async () => {
    const models = await runtime();
    const held = trackPackageRegistrations(models, () => undefined);
    // a provider pi does not build in needs an address for its models
    expect(() => models.registerProvider('lab', { api: 'openai-completions', models: [chat('m1')] })).toThrow(/baseUrl/);
    expect(held('lab')).toEqual([]);
  });
});
