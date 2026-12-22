import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { BrokerAnswer } from '../../../shared/remote-user';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';
import type { Platform } from '../../../platform/platform';
import { runPinnedTurn } from '../../client-snapshots';
import { installPlatform } from '../../platform-host';
import { copilotModelApi } from '../copilot-model-api';
import { PiRuntime } from '../pi-runtime';

const KEY = 'sk-or-fake';
const GATEWAY = 'https://gw.example.com/openrouter/api/v1';
const THREE_FLAGS = { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true, supportsMidConvoEffort: true };

function daemonPlatform() {
  const host = createFakeRemoteHost(async (): Promise<BrokerAnswer> => ({ type: 'api_key', key: KEY }));
  host.set('clientAuth', 'client-a', { providers: { openrouter: { type: 'api_key', hasKey: true, flatFee: false } } });
  return { platform: { ...createFakePlatform(), remote: host.remote } as Platform, host };
}

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await PiRuntime.disposeInstance();
  installPlatform(createFakePlatform());
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A core on a hand-written models.json; every request is recorded and answered with a 400, so none leaves the process. */
async function startCore(platform: Platform, providers: Record<string, unknown>) {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-added-model-')));
  dirs.push(agentDir);
  fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers }));
  fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: KEY } }));
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(new Request(input, init).url);
    return new Response('{}', { status: 400 });
  });
  installPlatform(platform);
  const runtime = PiRuntime.get(agentDir);
  await runtime.init();
  const modelRuntime = runtime.modelRuntime!;
  const inTurn = <T>(body: () => Promise<T>): Promise<T> => runPinnedTurn(platform.remote, 'p1', body);
  const askedAt = async (model: Model<Api>): Promise<string[]> => {
    urls.length = 0;
    await inTurn(() => modelRuntime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] } as never, { maxRetries: 0 } as never).result());
    return urls;
  };
  return { runtime, modelRuntime, inTurn, askedAt };
}

describe.each([
  ['this computer\'s core', () => createFakePlatform() as Platform],
  ['a daemon\'s core', () => daemonPlatform().platform],
])('a model added to GitHub Copilot in models.json without an API, on %s', (_core, platform) => {
  it('runs a Claude model through Anthropic Messages with every Claude default, and a GPT model through Responses', async () => {
    const { modelRuntime } = await startCore(platform(), { 'github-copilot': { models: [{ id: 'claude-opus-5.6', reasoning: true }, { id: 'claude-opus-5.6-plain' }, { id: 'gpt-9', reasoning: true }] } });
    const claude = modelRuntime.getModel('github-copilot', 'claude-opus-5.6')!;
    expect(claude).toMatchObject({ api: 'anthropic-messages', baseUrl: 'https://api.individual.githubcopilot.com', thinkingLevelMap: { off: null } });
    expect(claude.compat).toEqual({ forceAdaptiveThinking: true, ...THREE_FLAGS });
    expect(modelRuntime.getModel('github-copilot', 'claude-opus-5.6-plain')!.compat).toEqual({ supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true });
    expect(modelRuntime.getModel('github-copilot', 'gpt-9')).toMatchObject({ api: 'openai-responses', baseUrl: 'https://api.individual.githubcopilot.com' });
  }, 60_000);
});

describe('a Claude model added to OpenRouter in models.json without an API', () => {
  const added = { id: 'anthropic/claude-opus-9', reasoning: true };
  const MESSAGES = '/v1/messages?beta=true';

  it('is asked at the Anthropic address OpenRouter\'s own Claude models use, and at that place on a gateway route', async () => {
    const direct = await startCore(createFakePlatform(), { openrouter: { models: [added] } });
    expect(await direct.askedAt(direct.modelRuntime.getModel('openrouter', added.id)!)).toEqual([`https://openrouter.ai/api${MESSAGES}`]);
    await PiRuntime.disposeInstance();
    const routed = await startCore(createFakePlatform(), { openrouter: { baseUrl: GATEWAY, models: [added] } });
    expect(await routed.askedAt(routed.modelRuntime.getModel('openrouter', added.id)!)).toEqual([`https://gw.example.com/openrouter/api${MESSAGES}`]);
    expect(routed.runtime.userModelInfos().find((info) => info.value === `openrouter/${added.id}`)?.routedThrough).toBe('gw.example.com:443');
  }, 60_000);

  it('is asked at that place on the gateway of the device whose turn a host runs', async () => {
    const { platform, host } = daemonPlatform();
    const { modelRuntime, askedAt } = await startCore(platform, { openrouter: { models: [added] } });
    host.set('clientModels', 'client-a', { definitions: [{ id: 'openrouter', digest: 'd'.repeat(64), name: 'OpenRouter', api: 'openai-completions', route: 'direct', headerNames: [], models: [], builtinBaseUrl: GATEWAY }], builtinEntries: [], shown: {} });
    expect(await askedAt(modelRuntime.getModel('openrouter', added.id)!)).toEqual([`https://gw.example.com/openrouter/api${MESSAGES}`]);
  }, 60_000);
});

// GitHub Copilot's provider keeps only the models the sign-in lists for the plan, which the daemon asks of the filled-in ones.
it('lists a device\'s GitHub Copilot models by its plan on a daemon, each with the Claude defaults', async () => {
  const { platform, host } = daemonPlatform();
  host.set('clientAuth', 'client-a', { providers: { 'github-copilot': { type: 'oauth', expires: Date.now() + 3_600_000, hasKey: false, flatFee: true, availableModelIds: ['claude-opus-5.6', 'gpt-9'] } } });
  const { modelRuntime, inTurn } = await startCore(platform, { 'github-copilot': { models: [{ id: 'claude-opus-5.6', reasoning: true }, { id: 'claude-opus-5.7', reasoning: true }, { id: 'gpt-9' }] } });
  await inTurn(async () => {
    for (const available of [modelRuntime.getAvailableSnapshot(), await modelRuntime.getAvailable('github-copilot')]) {
      const models = available.filter((model) => model.provider === 'github-copilot');
      expect(models.map((model) => model.id)).toEqual(['claude-opus-5.6', 'gpt-9']);
      expect(models[0]).toMatchObject({ compat: { forceAdaptiveThinking: true, ...THREE_FLAGS }, thinkingLevelMap: { off: null } });
    }
  });
}, 60_000);

it('asks Copilot for a model\'s API with a token pi refreshes when it expired, at the address that token names', async () => {
  const { runtime, modelRuntime } = await startCore(createFakePlatform(), {});
  fs.writeFileSync(path.join(runtime.agentDir, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'gho_fake', access: 'tid=old;proxy-ep=proxy.individual.githubcopilot.com', expires: Date.now() - 1000 } }));
  const fresh = 'tid=new;proxy-ep=proxy.business.githubcopilot.com';
  const list = { data: [{ id: 'claude-opus-9', supported_endpoints: ['/v1/messages'] }] };
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
    Response.json(new Request(input, init).url === 'https://api.github.com/copilot_internal/v2/token' ? { token: fresh, expires_at: Math.floor(Date.now() / 1000) + 3600 } : list));
  const asked: [string, string | null][] = [];
  const api = await copilotModelApi(modelRuntime, 'claude-opus-9', { fetch: async (input, init) => {
    asked.push([String(input), new Headers(init?.headers).get('authorization')]);
    return Response.json(list);
  } });
  expect(api).toBe('anthropic-messages');
  expect(asked).toEqual([['https://api.business.githubcopilot.com/models', `Bearer ${fresh}`]]);
}, 60_000);
