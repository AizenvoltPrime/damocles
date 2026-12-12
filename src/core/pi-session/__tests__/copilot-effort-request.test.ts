import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Model } from '@earendil-works/pi-ai';
import { DEFAULT_MODELS } from '../../../shared/types/constants';
import { effortToPiThinking } from '../pi-models';

const catalog = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../../node_modules/@earendil-works/pi-ai/dist/providers/data/github-copilot.json', import.meta.url)), 'utf8'),
) as Record<string, Record<string, Model<'openai-completions'>>>;

const done = (): string =>
  [
    { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
    { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';

// pi 1.6.0 sends a Copilot Gemini model the reasoning effort it is asked for (#12110); each level Damocles offers must arrive as itself.
describe('GitHub Copilot Gemini reasoning effort on the wire', () => {
  const bodies: Array<Record<string, unknown>> = [];
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(done());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const geminis = DEFAULT_MODELS.filter((m) => m.piProvider === 'github-copilot' && m.piModelId!.startsWith('gemini-'));

  it.each(geminis.flatMap((info) => info.supportedEffortLevels!.map((level) => [info.piModelId!, level] as const)))('%s sends effort %s', async (id, level) => {
    const { streamSimple } = await import('@earendil-works/pi-ai/api/openai-completions');
    const { normalizeContext } = await import('@earendil-works/pi-ai/utils/transcript');
    const model = { ...catalog['openai-completions']![`chat:${id}`]!, baseUrl: origin };
    bodies.splice(0);
    const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    const reasoning = effortToPiThinking(level);
    if (reasoning === 'off') throw new Error(`${id} offers ${level}, which turns reasoning off`);
    const events = streamSimple(model, context, { apiKey: 'test', reasoning });
    for await (const event of events) if (event.type === 'error') throw new Error(event.error.errorMessage);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!['reasoning_effort']).toBe(level);
  });

  it('covers every Copilot Gemini entry', () => {
    expect(geminis.map((m) => m.piModelId)).toEqual(['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen']);
  });
});
