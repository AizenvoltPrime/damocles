import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../../../__mocks__/source-tree';
import { compareRouterModels, routerModelRank, type RouterModelKind } from '../../../../shared/user-models';
import { routerModelsToWrite } from '../definitions-store';
import {
  QUANTIZATION_PATTERN,
  ROUTER_CHAT_COMPAT,
  ROUTER_EFFORT_KWARGS,
  ROUTER_EFFORT_LEVELS,
  ROUTER_PATHS,
  ROUTER_STATUS_VALUES,
  SHARD_SUFFIX_PATTERN,
  classifyRouterModels,
  isQuantizationName,
  parseRouterModels,
  routerChatUrl,
  type RouterThinking,
} from '../llama-router';

// llama-router.ts is a port of pi's llama extension; this reads pi's shipped files so a pi update that changes the router API fails here.
const LLAMA_DIR = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'extensions', 'llama');
const read = (name: string): Promise<string> => readFile(join(LLAMA_DIR, name), 'utf8');
/** A JavaScript object literal of pi's with bare keys, string, boolean and null values, read as JSON. */
const piLiteral = (text: string): unknown => JSON.parse(text.replace(/([$\w]+):/g, '"$1":').replace(/,(\s*\})/g, '$1'));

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
    // the per-model thinking keys, which definitions-store.ts writes for a router model whose template thinks
    const spread = lines.flatMap((line) => /^\.\.\.(\w+)\.compat,$/.exec(line)?.[1] ?? []);
    expect(spread).toEqual(['thinking']);
    expect(lines.length).toBe(Object.keys(fixed).length + spread.length);
    // every thinking variant turns reasoning effort off, so the fixed keys and it are the whole compat
    const variants = [...provider.matchAll(/compat: \{ (supportsReasoningEffort: \w+)/g)].map((match) => match[1]);
    expect(variants.length).toBeGreaterThanOrEqual(3);
    expect(new Set(variants)).toEqual(new Set(['supportsReasoningEffort: false']));
    expect({ ...fixed, supportsReasoningEffort: false }).toEqual(ROUTER_CHAT_COMPAT);
  });

  it('reads a model\'s effort levels from its props as pi\'s client does, keeping strings only', async () => {
    const client = await read('client.js');
    expect(client).toContain('chat_template_caps: caps');
    expect(client).toContain('caps.reasoning_effort_levels');
    expect(client).toContain('levels.filter((level) => typeof level === "string")');
  });

  it('gives a model the thinking pi\'s provider derives from its template: its effort levels, else the enable_thinking switch', async () => {
    const provider = await read('provider.js');
    const levels = /const EFFORT_LEVELS = (\[[^\]]*\]);/.exec(provider)?.[1];
    expect(levels === undefined ? undefined : JSON.parse(levels)).toEqual([...ROUTER_EFFORT_LEVELS]);
    const kwargs = /const EFFORT_KWARGS = (\{[\s\S]*?\n\});/.exec(provider)?.[1];
    expect(kwargs === undefined ? undefined : piLiteral(kwargs)).toEqual(ROUTER_EFFORT_KWARGS);
    // off is "none" only for a template that renders it; each level maps to itself or null
    expect(provider).toContain('const thinkingLevelMap = levels.includes("none") ? { off: "none" } : {};');
    expect(provider).toContain('thinkingLevelMap[level] = levels.includes(level) ? level : null;');
    expect(provider).toContain('if (EFFORT_LEVELS.some((level) => levels.includes(level))) {');
    expect(provider).toContain('if (props.chat_template?.includes("enable_thinking")) {');
    const written = (thinking: RouterThinking) => routerModelsToWrite([], [{ id: 'm', name: 'm', image: false, thinking }])[0]!;
    const levelsCompat = /compat: (\{ supportsReasoningEffort: false, thinkingFormat: "chat-template", chatTemplateKwargs: EFFORT_KWARGS \})/.exec(provider)?.[1];
    expect(levelsCompat).toBeDefined();
    expect(written({ kind: 'levels', levels: ['low'], none: false })['compat']).toEqual(piLiteral(levelsCompat!.replace('EFFORT_KWARGS', kwargs!)));
    const switchMap = /thinkingLevelMap: (\{ off: "off"[^}]*\}),\s*compat: \{ supportsReasoningEffort: false, thinkingFormat: "qwen-chat-template" \}/.exec(provider)?.[1];
    expect(switchMap).toBeDefined();
    expect(written({ kind: 'switch' })).toMatchObject({ reasoning: true, thinkingLevelMap: piLiteral(switchMap!), compat: { thinkingFormat: 'qwen-chat-template' } });
  });

  it('classifies and orders router models as pi\'s model-kind.js does', async () => {
    const pi = (await import(pathToFileURL(join(LLAMA_DIR, 'model-kind.js')).href)) as {
      classifyLlamaModels: (catalog: unknown[]) => { model: { id: string }; kind: unknown }[];
      compareLlamaEntries: (left: unknown, right: unknown) => number;
      llamaModelRank: (kind: unknown) => number;
    };
    const catalog = [
      { id: 'q', source: 'preset', status: { value: 'unloaded', args: ['--hf-repo-draft', 'Z/D-GGUF', '--hf-repo', 'U/Q-GGUF'] } },
      { id: 'g', source: 'preset', status: { value: 'sleeping', args: ['--hf-repo', 'G/G-GGUF:Q8_0'] } },
      { id: 'mine', source: 'models_dir', status: { value: 'unloaded' } },
      { id: 'u/q-gguf:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
      { id: 'Z/D-GGUF:Q4_K_M', source: 'cache', status: { value: 'unloaded' } },
      { id: 'G/G-GGUF:Q8_0', source: 'cache', status: { value: 'unloaded' } },
      { id: 'G/G-GGUF:Q4_K_M', source: 'cache', status: { value: 'loaded' } },
      { id: 'plain', status: { value: 'unloaded' } },
    ];
    const ours = classifyRouterModels(parseRouterModels(JSON.stringify({ data: catalog }))!)
      .map(({ model, kind }) => ({ id: model.id, loaded: model.status === 'loaded' || model.status === 'sleeping', kind }))
      .sort(compareRouterModels);
    const theirs = pi.classifyLlamaModels(catalog).sort(pi.compareLlamaEntries);
    expect(ours.map((entry) => [entry.id, entry.kind])).toEqual(theirs.map((entry) => [entry.model.id, entry.kind]));
    const kindType = /export type LlamaModelKind = ([\s\S]*?\});\n/.exec(await read('model-kind.d.ts'))?.[1];
    const kinds = [...(kindType ?? '').matchAll(/type: "([a-z-]+)"/g)].map((match) => ({ type: match[1]!, preset: 'p' }) as RouterModelKind);
    expect(kinds.map((kind) => kind.type).sort()).toEqual(['cache', 'models-dir', 'preset', 'preset-draft', 'preset-repo', 'unknown']);
    expect(kinds.map(routerModelRank)).toEqual(kinds.map(pi.llamaModelRank));
  });

  it('reads load stages in the shape pi reads them, which llama.cpp also puts in the listing\'s status', async () => {
    const client = await read('client.js');
    expect(client).toContain('typeof value.current === "string" ? value.current : typeof value.stage === "string" ? value.stage : undefined');
    expect(client).toContain('ratio = (index + (stageRatio ?? 0)) / stages.length;');
  });
});
