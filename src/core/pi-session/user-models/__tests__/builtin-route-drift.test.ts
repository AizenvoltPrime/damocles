import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { builtinApiBases, routedRequestAddress } from '../builtin-models';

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
      'openrouter-images': 'https://openrouter.ai/api/v1',
    });
    expect(routedRequestAddress('https://gw.example.com/v1', bases, 'anthropic-messages')).toBe('https://gw.example.com');
  });
});
