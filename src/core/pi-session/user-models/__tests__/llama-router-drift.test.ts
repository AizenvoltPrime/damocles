import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { QUANTIZATION_PATTERN, ROUTER_CHAT_COMPAT, ROUTER_PATHS, ROUTER_STATUS_VALUES, SHARD_SUFFIX_PATTERN, isQuantizationName, routerChatUrl } from '../llama-router';

// llama-router.ts is a port of pi's llama extension; this reads pi's shipped files so a pi update that changes the router API fails here.
const LLAMA_DIR = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'extensions', 'llama');
const read = (name: string): Promise<string> => readFile(join(LLAMA_DIR, name), 'utf8');

describe('llama.cpp router drift against pi\'s llama extension', () => {
  it('requests the paths pi\'s client requests, except the never-ending /models/sse stream', async () => {
    const client = await read('client.js');
    const piPaths = new Set([...client.matchAll(/(?:request|fetchServer)\(\s*[`"](\/[a-z/]+)/g)].map((match) => match[1]!));
    expect(piPaths.has('/models/sse')).toBe(true);
    piPaths.delete('/models/sse');
    expect([...piPaths].sort()).toEqual([...ROUTER_PATHS].sort());
    expect(ROUTER_PATHS as readonly string[]).not.toContain('/models/sse');
    expect(client).toContain('?reload=1');
    expect(client).toContain('autoload: "false"');
  });

  it('sends the router key as pi\'s client does, as a bearer', async () => {
    expect(await read('client.js')).toContain('headers.set("Authorization", `Bearer ${this.apiKey}`)');
  });

  it('knows the status values pi\'s client types, and its failed flag and exit code', async () => {
    const types = await read('client.d.ts');
    const union = /export type LlamaModelStatus = ([^;]+);/.exec(types)?.[1];
    expect(union).toBeDefined();
    const piValues = [...union!.matchAll(/"([a-z]+)"/g)].map((match) => match[1]!);
    expect(piValues.sort()).toEqual([...ROUTER_STATUS_VALUES].sort());
    const client = await read('client.js');
    expect(client).toContain('status.failed');
    expect(client).toContain('status.exit_code');
    // a cancelled download is unloaded, as runWithProgress's cancel in index.js does
    expect(await read('index.js')).toMatch(/cancel: \(\) => client\.unload\(model\)/);
  });

  it('derives the chat URL and searches Hugging Face as pi does', async () => {
    expect(await read('client.js')).toContain('return `${normalizeLlamaServerUrl(serverUrl)}/v1`;');
    expect(routerChatUrl('http://h:1')).toBe('http://h:1/v1');
    const huggingFace = await read('huggingface.js');
    expect(huggingFace).toContain('`/api/models?${params}`');
    expect(huggingFace).toContain('?blobs=true');
    expect(huggingFace).toMatch(/filter: "gguf",\s*sort: "downloads",\s*direction: "-1"/);
    for (const source of ['env.HF_TOKEN?', 'env.HF_TOKEN_PATH', 'join(env.HF_HOME, "token")', 'join(env.XDG_CACHE_HOME, "huggingface", "token")', 'join(homedir(), ".cache", "huggingface", "token")']) {
      expect(huggingFace).toContain(source);
    }
  });

  it('reads quantizations from file names with pi\'s patterns, and accepts each name they read', async () => {
    const huggingFace = await read('huggingface.js');
    expect(huggingFace).toContain(`const QUANTIZATION_PATTERN = ${QUANTIZATION_PATTERN.toString()};`);
    expect(huggingFace).toContain(`const SHARD_SUFFIX_PATTERN = ${SHARD_SUFFIX_PATTERN.toString()};`);
    expect(huggingFace).toContain('stem.match(QUANTIZATION_PATTERN)?.[1]?.toUpperCase()');
    for (const file of ['m-Q4_K_M', 'm-UD-Q4_K_XL', 'm.IQ2_XXS', 'm_BF16', 'm-f16', 'm-MXFP4_MOE', 'm-ud-iq1_s']) {
      const name = QUANTIZATION_PATTERN.exec(file)?.[1]?.toUpperCase();
      expect(name !== undefined && isQuantizationName(name), file).toBe(true);
    }
  });

  it('falls back to the context_length the router reports for an unloaded model, as pi does', async () => {
    expect(await read('provider.js')).toContain('model.meta?.n_ctx_train ?? model.context_length');
  });

  it('gives router models the compat pi\'s llama.cpp provider gives them, no key more or less', async () => {
    const provider = await read('provider.js');
    const literal = /function toPiModel\([\s\S]*?\n {8}compat: \{\n([\s\S]*?)\n {8}\},/.exec(provider)?.[1];
    expect(literal).toBeDefined();
    const lines = literal!.split('\n').map((line) => line.trim());
    const fixed = Object.fromEntries(lines.flatMap((line) => {
      const entry = /^(\w+): (.+),$/.exec(line);
      return entry ? [[entry[1]!, JSON.parse(entry[2]!) as unknown]] : [];
    }));
    expect(fixed).toEqual(ROUTER_CHAT_COMPAT);
    // the one key pi sets per model, which definitions-store.ts writes for a router model whose template thinks
    const conditional = lines.flatMap((line) => /^\.\.\.\(\w+ && \{ (\w+): /.exec(line)?.[1] ?? []);
    expect(conditional).toEqual(['thinkingFormat']);
    expect(lines.length).toBe(Object.keys(fixed).length + conditional.length);
  });

  it('reads load stages in the shape pi reads them, which llama.cpp also puts in the listing\'s status', async () => {
    const client = await read('client.js');
    expect(client).toContain('typeof value.current === "string" ? value.current : typeof value.stage === "string" ? value.stage : undefined');
    expect(client).toContain('ratio = (index + (stageRatio ?? 0)) / stages.length;');
  });
});
