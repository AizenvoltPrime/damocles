import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { ROUTED_API_SUFFIXES } from '../route';

// The routed suffixes are the one request each API's pi-ai stream makes; this reads pi-ai's and its SDKs' shipped files so an
// update that changes a stream's request, or makes it ignore a custom fetch, fails here.
const MODULES = join(REPO_ROOT, 'node_modules');
const read = (...path: string[]): Promise<string> => readFile(join(MODULES, ...path), 'utf8');
const api = (name: string): Promise<string> => read('@earendil-works', 'pi-ai', 'dist', 'api', `${name}.js`);

describe('routed APIs drift against pi-ai', () => {
  it('routes exactly the APIs whose stream sends through options.fetch, each with the one request it makes', () => {
    expect(ROUTED_API_SUFFIXES).toEqual({
      'openai-completions': ['/chat/completions'],
      'openai-responses': ['/responses'],
      'anthropic-messages': ['/v1/messages?beta=true'],
      'mistral-conversations': ['/v1/chat/completions'],
      'pi-messages': ['/messages'],
    });
  });

  it('finds each routed stream taking the custom fetch', async () => {
    for (const name of Object.keys(ROUTED_API_SUFFIXES)) expect(await api(name)).toContain('options?.fetch');
  });

  it('finds the OpenAI SDK calls and the paths they post to', async () => {
    const completions = await api('openai-completions');
    expect(completions).toContain('client.chat.completions.create(');
    expect([...completions.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0])).toEqual(['client.chat.completions.create(']);
    expect(await read('openai', 'resources', 'chat', 'completions', 'completions.js')).toContain("this._client.post('/chat/completions'");
    const responses = await api('openai-responses');
    expect([...responses.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0])).toEqual(['client.responses.create(']);
    expect(await read('openai', 'resources', 'responses', 'responses.js')).toContain("this._client.post('/responses'");
  });

  it('finds the Anthropic SDK\'s beta messages call and its path', async () => {
    const messages = await api('anthropic-messages');
    const calls = new Set([...messages.matchAll(/client\.[a-zA-Z.]+\(/g)].map((match) => match[0]));
    expect([...calls].sort()).toEqual(['client.beta.messages.create(', 'client.withOptions(']);
    expect(await read('@anthropic-ai', 'sdk', 'resources', 'beta', 'messages', 'messages.js')).toContain("this._client.post('/v1/messages?beta=true'");
  });

  it('finds the paths Mistral\'s and pi\'s own streams compose', async () => {
    expect(await api('mistral-conversations')).toContain('new URL("v1/chat/completions", baseUrl)');
    expect(await api('pi-messages')).toContain('new URL(`${model.baseUrl.replace(/\\/+$/u, "")}/messages`)');
  });

  it('leaves out Google\'s stream, which refuses a custom fetch, and Bedrock\'s, which never uses one', async () => {
    expect(await api('google-generative-ai')).toContain('options.fetch !== globalThis.fetch');
    expect(await api('bedrock-converse-stream')).not.toMatch(/options\??\.fetch/);
    expect(Object.keys(ROUTED_API_SUFFIXES)).not.toContain('google-generative-ai');
    expect(Object.keys(ROUTED_API_SUFFIXES)).not.toContain('bedrock-converse-stream');
  });
});
