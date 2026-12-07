import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { BUILTIN_ACCOUNTS, builtinApiBases, routedRequestAddress, servedBuiltinBases } from '../builtin-models';
import { builtinRoutedApi, routedDefinition } from '../route';
import { REQUEST_METHODS } from '../sync';

// routeRequests (builtin-models.ts) wraps ModelRuntime's public request methods; this reads pi's shipped files so an update
// that sends a request past them, or takes the address from somewhere other than the model they were given, fails here.
const DIST = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core');
const read = (file: string): Promise<string> => readFile(join(DIST, file), 'utf8');

describe('the request seam a gateway route uses drifts against pi', () => {
  it('finds the agent\'s and the cache warmer\'s requests going through the runtime\'s public streamSimple', async () => {
    expect(await read('sdk.js')).toContain('return modelRuntime.streamSimple(model, context, requestOptions);');
    expect(await read('cache-warmer.js')).toMatch(/this\.models\s*\.streamSimple\(run\.model,/);
  });

  it('finds every request method preparing the model it was given and sending prepared.model', async () => {
    const runtime = await read('model-runtime.js');
    expect(runtime.match(/const prepared = await this\.prepareRequest\(model, options\);/g)).toHaveLength(6);
    for (const call of ['stream', 'streamSimple', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify']) {
      expect(runtime).toContain(`prepared.provider.${call}(prepared.model,`);
    }
    // the one other address a request takes is a sign-in's own (GitHub Copilot), which takes no route
    expect(runtime).toContain('const requestModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;');
  });

  // bindStoredSecretsToOrigin and withoutProviderAttribution wrap exactly REQUEST_METHODS; complete and completeSimple reach them.
  it('finds REQUEST_METHODS naming every ModelRuntime method that prepares a request or hands one to another', async () => {
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const prototype = ModelRuntime.prototype as unknown as Record<string, unknown>;
    const methods = Object.getOwnPropertyNames(prototype).filter((name) => name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === 'function');
    const source = (name: string): string => String(prototype[name]);
    const requesting = methods.filter((name) => source(name).includes('this.prepareRequest(') || REQUEST_METHODS.some((method) => method !== name && source(name).includes(`this.${method}(`)));
    expect(requesting.sort()).toEqual([...REQUEST_METHODS, 'complete', 'completeSimple'].sort());
    expect(source('complete')).toContain('return this.stream(model, context, options).result();');
    expect(source('completeSimple')).toContain('return this.streamSimple(model, context, options).result();');
  });

  it('finds a provider-level models.json baseUrl composed onto every model, whatever its API', async () => {
    expect(await read('provider-composer.js')).toContain('const baseUrl = config.oauth === "radius" ? model.baseUrl : (config.baseUrl ?? model.baseUrl);');
  });

  it('finds OpenRouter\'s Anthropic Messages models one segment above its chat address in pi-ai\'s catalog', async () => {
    const compat = await import('@earendil-works/pi-ai/compat');
    const bases = builtinApiBases(compat.getModels('openrouter'), compat.getImageModels('openrouter'));
    expect(bases?.mainApi).toBe('openai-completions');
    expect(Object.fromEntries(bases!.bases)).toEqual({
      'openai-completions': 'https://openrouter.ai/api/v1',
      'anthropic-messages': 'https://openrouter.ai/api',
      'openrouter-chat-images': 'https://openrouter.ai/api/v1',
      'openrouter-images': 'https://openrouter.ai/api/v1',
    });
    expect(routedRequestAddress('https://gw.example.com/v1', bases, 'anthropic-messages')).toBe('https://gw.example.com');
  });

  // a served request is told apart by its suffix alone, and both chat and chat-images send /chat/completions
  it('serves OpenRouter\'s image APIs on its route, image chat at the address of the chat API sharing its path, and no other provider\'s', async () => {
    const compat = await import('@earendil-works/pi-ai/compat');
    const gateway = 'https://gw.example.com/openrouter/api/v1';
    const bases = builtinApiBases(compat.getModels('openrouter'), compat.getImageModels('openrouter'))!;
    const openrouter = servedBuiltinBases(gateway, bases);
    expect(openrouter['openrouter-images']).toBe(gateway);
    expect(Object.keys(openrouter)).not.toContain('openrouter-chat-images');
    expect(routedRequestAddress(gateway, bases, 'openrouter-chat-images')).toBe(openrouter['openai-completions']);
    for (const provider of ['anthropic', 'openai'] as const) {
      const served = servedBuiltinBases('https://gw.example.com/v1', builtinApiBases(compat.getModels(provider), compat.getImageModels(provider as never))!);
      expect(Object.keys(served)).not.toContain('openrouter-images');
      expect(Object.keys(served)).not.toContain('openrouter-chat-images');
    }
  });

  // a built-in google model on a host keeps the device's brokered key; only a user definition routes Google through this computer
  it('finds pi\'s built-in google models on the Google API at one address, with no account that takes a gateway route', async () => {
    const compat = await import('@earendil-works/pi-ai/compat');
    const models = compat.getModels('google');
    expect(models.length).toBeGreaterThan(0);
    expect(new Set(models.map((model) => model.api))).toEqual(new Set(['google-generative-ai']));
    expect(new Set(models.map((model) => model.baseUrl))).toEqual(new Set(['https://generativelanguage.googleapis.com/v1beta']));
    // every catalog id is one the Google rule composes, so a user definition copying them routes each
    expect(routedDefinition('google-generative-ai', models.map((model) => model.id))).toEqual(models.map((model) => model.id));
    expect(BUILTIN_ACCOUNTS.some((account) => account.provider === 'google')).toBe(false);
    expect(builtinRoutedApi('google-generative-ai')).toBe(false);
    expect(Object.keys(servedBuiltinBases('https://gw.example.com/v1', builtinApiBases(compat.getModels('openrouter'))!))).not.toContain('google-generative-ai');
  });
});
