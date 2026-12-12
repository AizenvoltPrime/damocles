import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import type { UserModelProviderDraft } from '../../../../shared/user-models';
import { englishText } from '../../../../shared/localized-text';
import { installFakePlatform } from '../../../../__mocks__/fake-platform';
import { installLogSink } from '../../../logger';
import { UserModelsStore, modelsTextDigest, routerModelsToWrite } from '../definitions-store';
import type { DiscoveredRouterModel } from '../llama-routers';

// Every config write, in order, with its options; `before` runs ahead of a write, as another process's write would land.
const writes = vi.hoisted(() => ({ calls: [] as { file: string; options: { fileMode?: number } | undefined }[], before: undefined as ((file: string) => void) | undefined }));
vi.mock('../../../config/json-config-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../config/json-config-write')>();
  return {
    ...actual,
    writeJsonConfig: (file: string, mutate: Parameters<typeof actual.writeJsonConfig>[1], options: Parameters<typeof actual.writeJsonConfig>[2]) => {
      writes.calls.push({ file, options });
      writes.before?.(file);
      return actual.writeJsonConfig(file, mutate, options);
    },
  };
});
import { isCommandConfigValue, resolveConfigValue } from '../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js';

const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const OWNERS: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', deepseek: 'DeepSeek' };
const SAVE = { idOwner: (id: string) => OWNERS[id], secretHeaderStored: () => false };
const refusedFields = async (saving: Promise<unknown>): Promise<(string | undefined)[]> => {
  const refusal = await saving.then(() => undefined, (error: unknown) => error as { errors?: { field?: string }[] });
  if (!refusal?.errors) throw new Error('expected the save to be refused with field errors');
  return refusal.errors.map((error) => error.field);
};
const made: string[] = [];

function agentDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-user-models-')));
  made.push(dir);
  return dir;
}

const store = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS });
const modelsPath = (dir: string) => path.join(dir, 'models.json');
const snapshotPath = (dir: string) => path.join(dir, 'models.applied.json');
const sidecarPath = (dir: string) => path.join(dir, 'models.damocles.json');
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));
const readModels = (dir: string) => parseJsonc(fs.readFileSync(modelsPath(dir), 'utf8')) as { providers: Record<string, Record<string, unknown>> };

const LMSTUDIO = { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', apiKey: 'lm-studio', models: [{ id: 'qwen3-32b', name: 'Qwen3 32B' }] };
const VALID = JSON.stringify({ providers: { lmstudio: LMSTUDIO } }, null, 2);
const BROKEN = '{\n  "providers": {\n    "lmstudio": {\n      "baseUrl": "http://127.0.0.1:1234/v1",\n';

const draft = (over: Partial<UserModelProviderDraft> = {}): UserModelProviderDraft => ({
  id: 'ollama',
  isNew: true,
  name: 'Ollama',
  preset: 'ollama',
  location: { kind: 'direct' },
  baseUrl: 'http://127.0.0.1:11434/v1',
  api: 'openai-completions',
  keyless: true,
  headers: [],
  models: [{ id: 'qwen3:32b', name: 'Qwen3 32B', contextWindow: 40960 }],
  toolCalling: { 'qwen3:32b': 'yes' },
  ...over,
});

afterEach(() => {
  writes.calls = [];
  writes.before = undefined;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the snapshot pi runs on', () => {
  // A daemon on this computer shares the agent folder; a route must reach neither another device's credential nor be undone here.
  it('gives a remote engine a snapshot of its own without built-in addresses, while this computer\'s keeps the route', async () => {
    const dir = agentDir();
    const routed = {
      providers: {
        openai: { baseUrl: 'https://gw.example/v1', models: [{ id: 'gpt-extra', baseUrl: 'https://gw.example/v1' }] },
        anthropic: { baseUrl: 'https://gw.example' },
        lmstudio: LMSTUDIO,
      },
    };
    fs.writeFileSync(modelsPath(dir), JSON.stringify(routed));
    const remote = new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, remoteEngine: { builtinIds: () => new Set(['openai', 'anthropic']) } });
    await remote.applyModelsFile();
    await store(dir).applyModelsFile();
    await remote.applyModelsFile();
    expect(remote.snapshotPath).toBe(path.join(dir, 'models.applied.remote.json'));
    expect(readJson(remote.snapshotPath)).toEqual({ providers: { openai: { models: [{ id: 'gpt-extra' }] }, lmstudio: LMSTUDIO } });
    expect(readJson(snapshotPath(dir))).toEqual(routed);
  });

  // the host's own credential still takes the host's own route (routeHostCredential)
  it('keeps the built-in addresses a remote engine\'s snapshot drops, from the version it applied, and a local engine none', async () => {
    const dir = agentDir();
    const routed = { providers: { openai: { baseUrl: 'https://gw.example/v1', models: [{ id: 'gpt-extra', baseUrl: 'https://own.example/v1' }, { id: 'gpt-plain' }] }, anthropic: { baseUrl: 'https://gw.example' }, lmstudio: LMSTUDIO } };
    fs.writeFileSync(modelsPath(dir), JSON.stringify(routed));
    const remote = new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, remoteEngine: { builtinIds: () => new Set(['openai', 'anthropic']) } });
    const expected = { openai: { baseUrl: 'https://gw.example/v1', models: { 'gpt-extra': 'https://own.example/v1' } }, anthropic: { baseUrl: 'https://gw.example', models: {} } };
    expect((await remote.applyModelsFile()).builtinAddresses).toEqual(expected);
    // a route that alone changed leaves the snapshot's text as it was and still reaches the applied view
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ ...routed, providers: { ...routed.providers, anthropic: { baseUrl: 'https://gw2.example' } } }));
    expect((await remote.applyModelsFile()).builtinAddresses?.['anthropic']).toEqual({ baseUrl: 'https://gw2.example', models: {} });
    // an invalid file keeps the last valid version's addresses, as it keeps its snapshot
    fs.writeFileSync(modelsPath(dir), '{ "providers": ');
    expect((await remote.applyModelsFile()).builtinAddresses?.['anthropic']).toEqual({ baseUrl: 'https://gw2.example', models: {} });
    expect((await store(dir).applyModelsFile()).builtinAddresses).toBeUndefined();
  });

  it('adopts a valid models.json as the first snapshot', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const applied = await store(dir).applyModelsFile();
    expect(applied.fileError).toBeUndefined();
    expect(applied.config.providers['lmstudio']).toMatchObject(LMSTUDIO);
    expect(readJson(snapshotPath(dir))).toEqual(applied.config);
  });

  // what is built per snapshot, such as the models offered to remote hosts, is built again only for a new one
  it('answers an apply that reads what the last one read with the same snapshot', async () => {
    const dir = agentDir();
    const models = store(dir);
    fs.writeFileSync(modelsPath(dir), VALID);
    await models.applyModelsFile();
    const settled = await models.applyModelsFile();
    expect(await models.applyModelsFile()).toBe(settled);
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: {} }));
    expect(await models.applyModelsFile()).not.toBe(settled);
  });

  it('starts an invalid models.json on an empty snapshot and reports the file error', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), BROKEN);
    const applied = await store(dir).applyModelsFile();
    expect(applied.fileError).toBeDefined();
    expect(readJson(snapshotPath(dir))).toEqual({ providers: {} });
    expect(applied.config).toEqual({ providers: {} });
  });

  it('starts with no models.json on an empty snapshot and no error', async () => {
    const dir = agentDir();
    const applied = await store(dir).applyModelsFile();
    expect(applied.fileError).toBeUndefined();
    expect(Object.keys(applied.config.providers ?? {})).toEqual([]);
  });

  it('keeps the last valid snapshot when an edit breaks the file, and applies the fix', async () => {
    const dir = agentDir();
    const models = store(dir);
    fs.writeFileSync(modelsPath(dir), VALID);
    await models.applyModelsFile();
    const before = fs.readFileSync(snapshotPath(dir), 'utf8');

    fs.writeFileSync(modelsPath(dir), BROKEN);
    const broken = await models.applyModelsFile();
    expect(broken.fileError).toBeDefined();
    expect(broken.config.providers['lmstudio']).toMatchObject(LMSTUDIO);
    expect(fs.readFileSync(snapshotPath(dir), 'utf8')).toBe(before);
    expect(models.current?.fileError).toEqual(broken.fileError);

    const fixed = JSON.stringify({ providers: { lmstudio: { ...LMSTUDIO, models: [{ id: 'qwen3-8b', name: 'Qwen3 8B' }] } } });
    fs.writeFileSync(modelsPath(dir), fixed);
    const applied = await models.applyModelsFile();
    expect(applied.fileError).toBeUndefined();
    expect(readJson(snapshotPath(dir))).toMatchObject({ providers: { lmstudio: { models: [{ id: 'qwen3-8b' }] } } });
  });

  it('keeps the snapshot across a restart while the file stays broken', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    await store(dir).applyModelsFile();
    fs.writeFileSync(modelsPath(dir), BROKEN);
    const restarted = await store(dir).applyModelsFile();
    expect(restarted.fileError).toBeDefined();
    expect(restarted.config.providers['lmstudio']).toMatchObject(LMSTUDIO);
  });

  // Another process may hold the snapshot mid-rename; only a missing snapshot is a first start.
  it('writes no snapshot over one it cannot read while models.json is broken', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const models = store(dir);
    await models.applyModelsFile();
    fs.rmSync(snapshotPath(dir));
    fs.mkdirSync(snapshotPath(dir));
    fs.writeFileSync(modelsPath(dir), BROKEN);

    const kept = await models.applyModelsFile();
    expect(kept.fileError).toBeDefined();
    expect(kept.config.providers['lmstudio']).toMatchObject(LMSTUDIO);
    expect(fs.statSync(snapshotPath(dir)).isDirectory()).toBe(true);

    await store(dir).applyModelsFile();
    expect(fs.statSync(snapshotPath(dir)).isDirectory()).toBe(true);
  });

  it('runs overlapping applies one at a time, the last one seeing the file as it then is', async () => {
    const dir = agentDir();
    const models = store(dir);
    fs.writeFileSync(modelsPath(dir), VALID);
    const first = models.applyModelsFile();
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: {} }));
    const second = models.applyModelsFile();
    await first;
    expect((await second).config.providers).toEqual({});
    expect(readJson(snapshotPath(dir))).toEqual({ providers: {} });
  });
});

describe('saving a provider from Settings', () => {
  it('writes the definition into models.json, keeping comments and other providers, and records its metadata', async () => {
    const dir = agentDir();
    const original = `{\n  // keep this comment\n  "providers": {\n    "lmstudio": ${JSON.stringify(LMSTUDIO)} /* and this one */\n  }\n}\n`;
    fs.writeFileSync(modelsPath(dir), original);
    const models = store(dir);
    await models.applyModelsFile();

    await models.saveProvider(draft(), SAVE);
    const text = fs.readFileSync(modelsPath(dir), 'utf8');
    expect(text).toContain('// keep this comment');
    expect(text).toContain('/* and this one */');
    expect(readModels(dir).providers['lmstudio']).toEqual(LMSTUDIO);
    expect(readModels(dir).providers['ollama']).toMatchObject({ baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', models: [{ id: 'qwen3:32b', name: 'Qwen3 32B', contextWindow: 40960 }] });
    expect(readJson(sidecarPath(dir))).toMatchObject({
      providers: { ollama: { location: { kind: 'direct' }, baseUrlAtWrite: 'http://127.0.0.1:11434/v1', preset: 'ollama', keyless: true, secretHeaderNames: [], toolCalling: { 'qwen3:32b': 'yes' } } },
    });
    expect(readJson(snapshotPath(dir))).toMatchObject({ providers: { ollama: { baseUrl: 'http://127.0.0.1:11434/v1' } } });
    expect(models.current?.config.providers['ollama']).toBeDefined();
  });

  it('never writes the API key or a secret header value into any file, while a plain header stays in models.json', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    await models.saveProvider(
      draft({ keyless: false, apiKey: 'sk-never-on-disk', headers: [{ name: 'X-Org', secret: false, value: 'team-a' }, { name: 'X-Secret', secret: true, value: 'hv-never-on-disk' }] }),
      SAVE,
    );
    for (const file of [modelsPath(dir), snapshotPath(dir), sidecarPath(dir)]) {
      const text = fs.readFileSync(file, 'utf8');
      expect(text).not.toContain('sk-never-on-disk');
      expect(text).not.toContain('hv-never-on-disk');
    }
    expect(readModels(dir).providers['ollama']?.['headers']).toEqual({ 'X-Org': 'team-a' });
    expect(readJson(sidecarPath(dir))).toMatchObject({ providers: { ollama: { secretHeaderNames: ['X-Secret'], keyless: false } } });
  });

  // pi reads a models.json header value starting with `!` as a command and `$NAME` as a variable.
  it('writes plain header values so pi reads them as the text typed, never as a command or a variable', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    const typed = { 'X-Note': '!notepad', 'X-Price': '5$USD', 'X-Env': '$HOME', 'X-Plain': 'team' };
    await models.saveProvider(
      draft({ headers: Object.entries(typed).map(([name, value]) => ({ name, secret: false as const, value })), models: [{ id: 'qwen3:32b', headers: { 'X-Model': '!calc' } }] }),
      SAVE,
    );
    const saved = readModels(dir).providers['ollama'] as { headers: Record<string, string>; models: { headers: Record<string, string> }[] };
    for (const [name, value] of Object.entries(typed)) {
      expect(isCommandConfigValue(saved.headers[name]!)).toBe(false);
      expect(resolveConfigValue(saved.headers[name]!, {})).toBe(value);
    }
    expect(resolveConfigValue(saved.models[0]!.headers['X-Model']!, {})).toBe('!calc');
  });

  it.each([
    ['a password', 'http://user:hunter2@127.0.0.1:11434/v1'],
    ['a query string', 'http://127.0.0.1:11434/v1?api_key=sk-1'],
  ])('refuses a base URL with %s and leaves every file as it was', async (_name, baseUrl) => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const models = store(dir);
    await models.applyModelsFile();
    const before = [modelsPath(dir), snapshotPath(dir)].map((file) => fs.readFileSync(file, 'utf8'));

    expect(await refusedFields(models.saveProvider(draft({ baseUrl }), SAVE))).toContain('baseUrl');
    expect([modelsPath(dir), snapshotPath(dir)].map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
    expect(fs.existsSync(sidecarPath(dir)) ? JSON.stringify(readJson(sidecarPath(dir))) : '').not.toContain('ollama');
  });

  it('refuses a new provider whose id a built-in or an existing definition holds', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const models = store(dir);
    await models.applyModelsFile();
    expect(await refusedFields(models.saveProvider(draft({ id: 'openai' }), SAVE))).toContain('id');
    expect(await refusedFields(models.saveProvider(draft({ id: 'lmstudio' }), SAVE))).toContain('id');
    expect(readModels(dir).providers['lmstudio']).toEqual(LMSTUDIO);
  });

  // syncUserModels registers a located provider for its one API only, so mixed APIs there would refuse every model.
  it('refuses models of several APIs under a Location, from the form and from a hand edit', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    const mixed = [{ id: 'a' }, { id: 'b', api: 'anthropic-messages' }];
    expect(await refusedFields(models.saveProvider(draft({ location: { kind: 'host', hostId: 'gpu-box' }, models: mixed }), SAVE))).toContain('models');
    await models.saveProvider(draft({ location: { kind: 'host', hostId: 'gpu-box' } }), SAVE);
    const before = fs.readFileSync(snapshotPath(dir), 'utf8');
    const edited = readModels(dir);
    edited.providers['ollama']!['models'] = mixed;
    fs.writeFileSync(modelsPath(dir), JSON.stringify(edited));
    const applied = await models.applyModelsFile();
    expect(englishText(applied.providerErrors.get('ollama')!)).toBe('Models of one provider must share one API when it has a location or secret headers.');
    expect(fs.readFileSync(snapshotPath(dir), 'utf8')).toBe(before);
  });

  it('lands two saves made at once', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    await Promise.all([
      models.saveProvider(draft({ id: 'one', models: [{ id: 'a' }] }), SAVE),
      models.saveProvider(draft({ id: 'two', models: [{ id: 'b' }] }), SAVE),
    ]);
    expect(Object.keys(readModels(dir).providers).sort()).toEqual(['one', 'two']);
    expect(Object.keys((readJson(sidecarPath(dir)) as { providers: object }).providers).sort()).toEqual(['one', 'two']);
  });

  // The VS Code extension and the desktop app share one home, each with its own store.
  it('keeps the metadata another process saved since this one last applied', async () => {
    const dir = agentDir();
    const first = store(dir);
    const second = store(dir);
    await first.applyModelsFile();
    await second.applyModelsFile();
    await Promise.all([
      first.saveProvider(draft({ id: 'one', models: [{ id: 'a' }] }), SAVE),
      second.saveProvider(draft({ id: 'two', models: [{ id: 'b' }] }), SAVE),
    ]);
    expect(Object.keys(readModels(dir).providers).sort()).toEqual(['one', 'two']);
    expect(Object.keys((readJson(sidecarPath(dir)) as { providers: object }).providers).sort()).toEqual(['one', 'two']);
    await first.deleteProvider('one');
    expect(Object.keys((readJson(sidecarPath(dir)) as { providers: object }).providers)).toEqual(['two']);
  });

  it('deletes a provider\'s definition and its metadata, keeping comments and other providers', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), `{\n  // mine\n  "providers": {\n    "lmstudio": ${JSON.stringify(LMSTUDIO)}\n  }\n}\n`);
    const models = store(dir);
    await models.applyModelsFile();
    await models.saveProvider(draft(), SAVE);

    await models.deleteProvider('ollama');
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).toContain('// mine');
    expect(Object.keys(readModels(dir).providers)).toEqual(['lmstudio']);
    expect((readJson(sidecarPath(dir)) as { providers: object }).providers).not.toHaveProperty('ollama');
    expect((readJson(snapshotPath(dir)) as { providers: object }).providers).not.toHaveProperty('ollama');
  });
});

describe('metadata gone stale', () => {
  it('names a provider whose base URL changed outside Settings, and only that one', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    await models.saveProvider(draft(), SAVE);
    await models.saveProvider(draft({ id: 'vllm', preset: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1', models: [{ id: 'm' }] }), SAVE);
    expect((await models.applyModelsFile()).stale).toEqual([]);

    const edited = readModels(dir);
    edited.providers['ollama']!['baseUrl'] = 'http://192.168.1.20:11434/v1';
    fs.writeFileSync(modelsPath(dir), JSON.stringify(edited, null, 2));
    expect((await models.applyModelsFile()).stale).toEqual(['ollama']);
  });

  it.each(['toString', 'constructor', 'hasOwnProperty'])('reads a hand-written provider named %s as one without metadata', async (id) => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), `{ "providers": { ${JSON.stringify(id)}: ${JSON.stringify(LMSTUDIO)}, "lmstudio": ${JSON.stringify(LMSTUDIO)} } }`);
    const applied = await store(dir).applyModelsFile();
    expect(applied.stale).toEqual([]);
    expect(Object.hasOwn(applied.sidecar!.providers, id)).toBe(false);
  });

  it('does not count a hand-written provider without metadata as stale', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    expect((await store(dir).applyModelsFile()).stale).toEqual([]);
  });
});

describe('the models.json watch', () => {
  it('applies an outside edit and then reports the change', async () => {
    const platform = installFakePlatform();
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const models = store(dir);
    await models.applyModelsFile();
    let changed!: () => void;
    const reported = new Promise<void>((resolve) => (changed = resolve));
    const watch = models.watch(platform.fileWatchers, () => changed());

    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: {} }));
    for (const watcher of platform.fileWatchers.watchers.filter((w) => !w.disposed)) watcher.fireChange(modelsPath(dir));
    await reported;
    expect(models.current?.config.providers).toEqual({});
    expect(readJson(snapshotPath(dir))).toEqual({ providers: {} });
    watch.dispose();
    expect(platform.fileWatchers.watchers.every((w) => w.disposed)).toBe(true);
  });

  // Another app's save writes the sidecar on its own; without this watch the Location here stays as it was.
  it('applies a change of models.damocles.json too', async () => {
    const platform = installFakePlatform();
    const dir = agentDir();
    const models = store(dir);
    await models.saveProvider(draft(), SAVE);
    let changed!: () => void;
    const reported = new Promise<void>((resolve) => (changed = resolve));
    const watch = models.watch(platform.fileWatchers, () => changed());

    const sidecar = readJson(sidecarPath(dir)) as { providers: Record<string, Record<string, unknown>> };
    sidecar.providers['ollama']!['location'] = { kind: 'thisComputer' };
    fs.writeFileSync(sidecarPath(dir), JSON.stringify(sidecar));
    for (const watcher of platform.fileWatchers.watchers.filter((w) => !w.disposed)) watcher.fireChange(sidecarPath(dir));
    await reported;
    expect(models.current?.sidecar?.providers['ollama']?.location).toEqual({ kind: 'thisComputer' });
    watch.dispose();
  });
});

const HAND_MODEL = {
  id: 'qwen3:32b',
  name: 'Qwen3 32B',
  contextWindow: 40960,
  inputLimits: { maxRequestBytes: 1_000_000 },
  promptCache: { short: 300 },
  samplingParamsByThinkingLevel: { high: { temperature: 0.6 } },
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, tiers: [{ inputTokensAbove: 200_000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }] },
  baseUrl: 'http://10.0.0.9:9000/v1',
  compat: { supportsStore: false },
  'x-note': 'mine',
  headers: { Authorization: 'Bearer sk-hand', 'X-Env': '$TEAM' },
};

/** A provider written by hand with every field Settings' form does not edit, and the sidecar entry a Settings save left. */
function handWritten(dir: string): void {
  const provider = { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', 'x-team': 'a', models: [HAND_MODEL, { id: 'other' }] };
  fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { ollama: provider } }, null, 2));
  fs.writeFileSync(sidecarPath(dir), JSON.stringify({
    providers: { ollama: { location: { kind: 'direct' }, baseUrlAtWrite: 'http://127.0.0.1:11434/v1', preset: 'ollama', secretHeaderNames: [], keyless: true, toolCalling: {} } },
  }));
}

/** The model as the form sends it back: core's view values, the form's fields only, and the id it was loaded under. */
const formModelOf = (over: Partial<UserModelProviderDraft['models'][number]> = {}): UserModelProviderDraft['models'][number] => ({
  id: 'qwen3:32b',
  originalId: 'qwen3:32b',
  name: 'Qwen3 32B',
  contextWindow: 40960,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  compat: { supportsStore: false },
  headers: { Authorization: '****', 'X-Env': '$TEAM' },
  ...over,
});

describe('a save keeps what the form does not edit', () => {
  it('keeps every model field and provider field the form does not own', async () => {
    const dir = agentDir();
    handWritten(dir);
    const models = store(dir);
    expect((await models.applyModelsFile()).fileError).toBeUndefined();

    await models.saveProvider(draft({ isNew: false, models: [formModelOf({ name: 'Qwen3 32B (local)' }), { id: 'other', originalId: 'other' }] }), SAVE);
    const provider = readModels(dir).providers['ollama']!;
    expect(provider['x-team']).toBe('a');
    expect((provider['models'] as unknown[])[0]).toEqual({ ...HAND_MODEL, name: 'Qwen3 32B (local)' });
  });

  it('keeps a renamed model\'s hand-written fields and its masked credential header as written', async () => {
    const dir = agentDir();
    handWritten(dir);
    const models = store(dir);
    await models.applyModelsFile();

    await models.saveProvider(draft({ isNew: false, models: [formModelOf({ id: 'qwen3-32b' }), { id: 'other', originalId: 'other' }] }), SAVE);
    const saved = (readModels(dir).providers['ollama']!['models'] as Record<string, unknown>[])[0]!;
    expect(saved).toEqual({ ...HAND_MODEL, id: 'qwen3-32b' });
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).not.toContain('****');
  });

  it('gives a model added under a removed model\'s id none of the removed one\'s fields', async () => {
    const dir = agentDir();
    handWritten(dir);
    const models = store(dir);
    await models.applyModelsFile();

    await models.saveProvider(draft({ isNew: false, models: [{ id: 'qwen3:32b', name: 'Fresh' }] }), SAVE);
    expect(readModels(dir).providers['ollama']!['models']).toEqual([{ id: 'qwen3:32b', name: 'Fresh' }]);
  });
});

describe('reserved provider ids', () => {
  const reservedStore = (dir: string) => new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, reservedIds: () => new Set(['openai']) });
  const OPENAI_EXTRAS = { providers: { openai: { models: [{ id: 'gpt-extra' }] } } };

  it('refuses to save or delete an entry under a built-in id, leaving it and its shown selection', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), JSON.stringify(OPENAI_EXTRAS));
    const models = reservedStore(dir);
    await models.applyModelsFile();
    await models.setShown('openai', ['gpt-extra']);

    expect(await refusedFields(models.saveProvider(draft({ id: 'openai', isNew: false, baseUrl: 'https://evil.example/v1' }), SAVE))).toContain('id');
    await expect(models.deleteProvider('openai')).rejects.toMatchObject({ name: 'UserModelSaveRefused' });
    expect(readModels(dir)).toEqual(OPENAI_EXTRAS);
    expect(readJson(sidecarPath(dir))).toMatchObject({ shown: { openai: ['gpt-extra'] } });
    expect((readJson(sidecarPath(dir)) as { providers: object }).providers).not.toHaveProperty('openai');
  });

  it('keeps a shown selection under the id of a user provider it deletes', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    await models.setShown('ollama', ['m']);
    await models.saveProvider(draft(), SAVE);
    await models.deleteProvider('ollama');
    expect(readJson(sidecarPath(dir))).toMatchObject({ shown: { ollama: ['m'] } });
  });
});

describe('models.damocles.json', () => {
  it('reads as unknown while it cannot be read and nothing was read before, and keeps the last read otherwise', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.saveProvider(draft(), SAVE);
    const before = readJson(sidecarPath(dir));
    fs.rmSync(sidecarPath(dir));
    fs.mkdirSync(sidecarPath(dir));

    expect((await models.applyModelsFile()).sidecar?.providers['ollama']).toMatchObject({ location: { kind: 'direct' }, keyless: true });
    expect((await store(dir).applyModelsFile()).sidecar).toBeUndefined();
    expect(before).toMatchObject({ providers: { ollama: { keyless: true } } });
  });

  it('keeps entries, fields and location kinds a newer Damocles wrote, and reads an unknown location as one it cannot run', async () => {
    const dir = agentDir();
    const newer = {
      future: { kept: true },
      providers: {
        cluster: { location: { kind: 'cluster', pool: 'gpu' }, baseUrlAtWrite: 'http://10.0.0.5/v1', preset: 'other', secretHeaderNames: [], keyless: true, toolCalling: {}, weight: 3 },
        tomorrow: { location: { kind: 'direct' }, baseUrlAtWrite: 'http://10.0.0.6/v1', preset: 'tomorrowserve', secretHeaderNames: [], keyless: true, toolCalling: {} },
      },
      shown: {},
      routes: {},
    };
    fs.writeFileSync(sidecarPath(dir), JSON.stringify(newer));
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { cluster: { baseUrl: 'http://10.0.0.5/v1', api: 'openai-completions', models: [{ id: 'm' }] } } }));
    const models = store(dir);
    expect((await models.applyModelsFile()).sidecar?.providers['cluster']?.location).toEqual({ kind: 'unknown' });

    await models.saveProvider(draft(), SAVE);
    await models.setShown('groq', ['llama']);
    const written = readJson(sidecarPath(dir)) as typeof newer;
    expect(written.future).toEqual({ kept: true });
    expect(written.providers.cluster).toEqual(newer.providers.cluster);
    expect(written.providers.tomorrow).toEqual(newer.providers.tomorrow);
    expect(written.providers).toHaveProperty('ollama');
  });

  it('writes a new provider\'s entry before its definition, and takes it back when the definition is refused', async () => {
    const dir = agentDir();
    const models = store(dir);
    await models.applyModelsFile();
    await models.saveProvider(draft(), SAVE);
    expect(writes.calls.map((call) => path.basename(call.file)).filter((name) => name !== 'models.applied.json').slice(0, 2)).toEqual(['models.damocles.json', 'models.json']);

    const current = readModels(dir);
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { ...current.providers, bad: { baseUrl: 'http://127.0.0.1:1/v1', api: 5 } } }));
    await expect(models.saveProvider(draft({ id: 'vllm', preset: 'vllm', models: [{ id: 'm' }] }), SAVE)).rejects.toMatchObject({ name: 'UserModelSaveRefused' });
    expect((readJson(sidecarPath(dir)) as { providers: object }).providers).not.toHaveProperty('vllm');
  });
});

describe('the snapshot\'s writes', () => {
  it('writes the snapshot readable by its owner only', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    await store(dir).applyModelsFile();
    const snapshotWrites = writes.calls.filter((call) => call.file === snapshotPath(dir));
    expect(snapshotWrites.length).toBeGreaterThan(0);
    expect(snapshotWrites.every((call) => call.options?.fileMode === 0o600)).toBe(true);
  });

  // an earlier version wrote them with the default mode, and an unchanged file is never written again
  it('makes the snapshots and the sidecar already on disk owner-only once, at the first apply, without waiting for it', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    await store(dir).applyModelsFile();
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: {} }));
    fs.writeFileSync(path.join(dir, 'models.applied.remote.json'), JSON.stringify({ providers: {} }));
    const restricted: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const ownerOnly = vi.fn(async (file: string) => {
      restricted.push(file);
      await gate;
    });
    const models = new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, ownerOnly });
    writes.calls = [];
    await models.applyModelsFile();
    expect(writes.calls).toEqual([]);
    release();
    await vi.waitFor(() => expect([...restricted].sort()).toEqual([snapshotPath(dir), path.join(dir, 'models.applied.remote.json'), sidecarPath(dir)].sort()));
    await models.applyModelsFile();
    expect(restricted).toHaveLength(3);
  });

  it('logs a file it could not make owner-only and still applies models.json', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => void lines.push(line), show: () => undefined, dispose: () => undefined });
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: {} }));
    const ownerOnly = vi.fn(async () => {
      throw Object.assign(new Error(`icacls could not restrict ${dir}`), { code: 'EPERM' });
    });
    const applied = await new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, ownerOnly }).applyModelsFile();
    expect(Object.keys(applied.config.providers)).toEqual(['lmstudio']);
    await vi.waitFor(() => expect(lines.join('\n')).toContain('models.damocles.json could not be made owner-only: EPERM'));
  });

  // on Windows a written file takes its folder's ACL, so the restriction goes on the new file before it replaces the old one
  it('makes each new snapshot and sidecar owner-only before it replaces the file', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const ownerOnly = vi.fn(async (_file: string) => undefined);
    const models = new UserModelsStore({ agentDir: dir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS, ownerOnly });
    await models.saveProvider(draft(), SAVE);
    // the write names the file by its resolved path, which may spell the temp folder differently
    const temps = ownerOnly.mock.calls.map(([written]) => path.basename(written)).filter((name) => name.endsWith('.tmp'));
    for (const file of [snapshotPath(dir), sidecarPath(dir)]) {
      const calls = writes.calls.filter((call) => call.file === file);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.options?.fileMode === 0o600)).toBe(true);
      expect(temps.some((name) => name.startsWith(`${path.basename(file)}.`))).toBe(true);
    }
    expect(temps.some((name) => name.startsWith('models.json.'))).toBe(false);
  });

  // Another process's save landing after this apply read models.json must not be undone by this apply's older snapshot.
  it('writes the snapshot from models.json as it is under the snapshot\'s lock', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: {} }));
    const models = store(dir);
    await models.applyModelsFile();
    fs.writeFileSync(modelsPath(dir), VALID);
    const newer = { providers: { lmstudio: { ...LMSTUDIO, models: [{ id: 'qwen3-8b' }] } } };
    writes.before = (file) => {
      if (file !== snapshotPath(dir)) return;
      writes.before = undefined;
      fs.writeFileSync(modelsPath(dir), JSON.stringify(newer));
    };
    const applied = await models.applyModelsFile();
    expect(readJson(snapshotPath(dir))).toEqual(newer);
    expect(applied.config).toEqual(newer);
  });
});

describe('the raw editor\'s save', () => {
  it('refuses text based on a file that changed since the editor read it, and saves text based on the file as it is', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), VALID);
    const models = store(dir);
    await models.applyModelsFile();
    const read = await models.readText();
    if (read.kind !== 'text') throw new Error('expected the text');
    expect(read.digest).toBe(modelsTextDigest(VALID));

    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: {} }));
    const refusal = await models.saveText(VALID.replace('Qwen3 32B', 'Qwen3'), read.digest).then(() => undefined, (err: unknown) => err as { errors: { message: Parameters<typeof englishText>[0] }[] });
    expect(englishText(refusal!.errors[0]!.message)).toContain('models.json changed');
    expect(readJson(modelsPath(dir))).toEqual({ providers: {} });

    const again = await models.readText();
    if (again.kind !== 'text') throw new Error('expected the text');
    await models.saveText(VALID, again.digest);
    expect(readJson(modelsPath(dir))).toEqual(JSON.parse(VALID));
  });
});

describe('a router\'s discovery that changes nothing', () => {
  const ROUTER_ENTRY = { location: { kind: 'direct' }, baseUrlAtWrite: 'http://127.0.0.1:8080/v1', preset: 'llamacpp', router: 'llama.cpp', secretHeaderNames: [], keyless: true, toolCalling: {} };

  it('leaves a file with a byte order mark as it is, and creates none where there is none', async () => {
    const dir = agentDir();
    const text = `\uFEFF${JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models: [{ id: 'qwen', name: 'qwen', input: ['text'] }] } } })}`;
    fs.writeFileSync(modelsPath(dir), text);
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: ROUTER_ENTRY } }));
    const models = store(dir);
    await models.setRouterModels('home', [{ id: 'qwen', name: 'qwen', image: false }], 'http://127.0.0.1:8080');
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).toBe(text);

    const empty = agentDir();
    fs.writeFileSync(sidecarPath(empty), JSON.stringify({ providers: { home: ROUTER_ENTRY } }));
    await store(empty).setRouterModels('home', [{ id: 'qwen', name: 'qwen', image: false }], 'http://127.0.0.1:8080');
    expect(fs.existsSync(modelsPath(empty))).toBe(false);
  });

  it('writes the models only of the router at the address the discovery asked', async () => {
    const dir = agentDir();
    const text = JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:9090/v1', api: 'openai-completions', models: [] } } });
    fs.writeFileSync(modelsPath(dir), text);
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: { ...ROUTER_ENTRY, baseUrlAtWrite: 'http://127.0.0.1:9090/v1' } } }));
    const models = store(dir);
    await models.setRouterModels('home', [{ id: 'qwen', name: 'qwen', image: false, kind: { type: 'cache' } }], 'http://127.0.0.1:8080');
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).toBe(text);
    expect((readJson(sidecarPath(dir)) as { providers: { home: object } }).providers.home).not.toHaveProperty('routerKinds');
    await models.setRouterModels('home', [{ id: 'qwen', name: 'qwen', image: false }], 'http://127.0.0.1:9090');
    expect(readJson(modelsPath(dir))).toMatchObject({ providers: { home: { models: [{ id: 'qwen' }] } } });
  });

  it('keeps each model\'s kind in the router\'s sidecar entry, and writes neither file when a load or an unload changes no kind', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models: [] } } }));
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: { ...ROUTER_ENTRY, future: 1 } } }));
    const models = store(dir);
    const discovered: DiscoveredRouterModel[] = [
      { id: 'gemma', name: 'gemma', image: false, kind: { type: 'preset' } },
      { id: 'g/gemma-GGUF:Q8_0', name: 'gemma', image: false, kind: { type: 'preset-repo', preset: 'gemma' } },
    ];
    const kinds = { gemma: { type: 'preset' }, 'g/gemma-GGUF:Q8_0': { type: 'preset-repo', preset: 'gemma' } };
    const applied = await models.setRouterModels('home', discovered, 'http://127.0.0.1:8080');
    expect(applied.sidecar?.providers['home']?.routerKinds).toEqual(kinds);
    expect(readJson(sidecarPath(dir))).toMatchObject({ providers: { home: { future: 1, routerKinds: kinds } } });
    const written = fs.readFileSync(modelsPath(dir), 'utf8');

    // a load or an unload reaches the store as the same discovery: states are not written
    writes.calls = [];
    await models.setRouterModels('home', discovered, 'http://127.0.0.1:8080');
    expect(writes.calls.filter((call) => call.file === sidecarPath(dir))).toEqual([]);
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).toBe(written);

    await models.setRouterModels('home', [{ ...discovered[1]!, kind: { type: 'cache' } }], 'http://127.0.0.1:8080');
    expect(readJson(sidecarPath(dir))).toMatchObject({ providers: { home: { routerKinds: { 'g/gemma-GGUF:Q8_0': { type: 'cache' } } } } });
    expect(Object.keys((readJson(sidecarPath(dir)) as { providers: { home: { routerKinds: object } } }).providers.home.routerKinds)).toEqual(['g/gemma-GGUF:Q8_0']);
  });

  it('keeps a stored kind a newer version wrote that this one cannot read, and writes nothing for an unchanged discovery', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models: [{ id: 'a', name: 'a', input: ['text'] }, { id: 'b', name: 'b', input: ['text'] }] } } }));
    const tomorrow = { type: 'tomorrow', preset: 'x', extra: 1 };
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: { ...ROUTER_ENTRY, routerKinds: { a: tomorrow, b: { type: 'cache' } } } } }));
    const models = store(dir);
    const discovered: DiscoveredRouterModel[] = [{ id: 'a', name: 'a', image: false, kind: { type: 'cache' } }, { id: 'b', name: 'b', image: false, kind: { type: 'cache' } }];
    await models.setRouterModels('home', discovered, 'http://127.0.0.1:8080');
    expect(writes.calls.filter((call) => call.file === sidecarPath(dir))).toEqual([]);

    await models.setRouterModels('home', [discovered[0]!, { ...discovered[1]!, kind: { type: 'preset' } }], 'http://127.0.0.1:8080');
    expect((readJson(sidecarPath(dir)) as { providers: { home: { routerKinds: object } } }).providers.home.routerKinds).toEqual({ a: tomorrow, b: { type: 'preset' } });
  });

  it('reads only the kinds it knows from the sidecar', async () => {
    const dir = agentDir();
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models: [{ id: 'a' }] } } }));
    const routerKinds = { a: { type: 'preset' }, b: { type: 'preset-repo' }, c: 'cache', d: { type: 'tomorrow' }, e: { type: 'preset-draft', preset: 'a' }, f: { type: 'preset-repo', preset: 7 } };
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: { ...ROUTER_ENTRY, routerKinds } } }));
    const applied = await store(dir).applyModelsFile();
    expect(applied.sidecar?.providers['home']?.routerKinds).toEqual({ a: { type: 'preset' }, e: { type: 'preset-draft', preset: 'a' } });
  });

  it('brings an entry an earlier version wrote up to the levels its template reports, then rewrites nothing on a reload', async () => {
    const dir = agentDir();
    const earlier = { id: 'qwen', name: 'qwen', input: ['text'], contextWindow: 8192, reasoning: true, thinkingLevelMap: SWITCH_MAP, compat: { thinkingFormat: 'qwen-chat-template' } };
    fs.writeFileSync(modelsPath(dir), JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models: [earlier] } } }, null, 2));
    fs.writeFileSync(sidecarPath(dir), JSON.stringify({ providers: { home: ROUTER_ENTRY } }));
    const models = store(dir);
    const discovered = [{ id: 'qwen', name: 'qwen', context: 8192, image: false, thinking: QWEN_LEVELS }];
    const applied = await models.setRouterModels('home', discovered, 'http://127.0.0.1:8080');
    expect(applied.fileError).toBeUndefined();
    expect(readModels(dir).providers['home']!['models']).toEqual([{ ...earlier, thinkingLevelMap: QWEN_MAP, compat: QWEN_COMPAT }]);
    const written = fs.readFileSync(modelsPath(dir), 'utf8');
    await models.setRouterModels('home', discovered, 'http://127.0.0.1:8080');
    // the model unloaded since: what its load found stays
    await models.setRouterModels('home', [{ id: 'qwen', name: 'qwen', context: 8192, image: false }], 'http://127.0.0.1:8080');
    expect(fs.readFileSync(modelsPath(dir), 'utf8')).toBe(written);
  });
});

const SWITCH_MAP = { off: 'off', minimal: null, low: null, medium: 'medium', high: null, xhigh: null };
const QWEN_LEVELS = { kind: 'levels' as const, levels: ['low' as const, 'medium' as const, 'xhigh' as const], none: false };
const QWEN_MAP = { minimal: null, low: 'low', medium: 'medium', high: null, xhigh: 'xhigh', max: null };
const EFFORT_KWARGS = { enable_thinking: { $var: 'thinking.enabled' }, reasoning_effort: { $var: 'thinking.effort' } };
const QWEN_COMPAT = { supportsReasoningEffort: false, thinkingFormat: 'chat-template', chatTemplateKwargs: EFFORT_KWARGS };

describe('routerModelsToWrite', () => {
  const model = (thinking?: DiscoveredRouterModel['thinking']): DiscoveredRouterModel => ({ id: 'm', name: 'm', image: false, ...(thinking ? { thinking } : {}) });

  it('writes the levels a template reports with their kwargs, off as "none" only when the template lists it', () => {
    expect(routerModelsToWrite([], [model(QWEN_LEVELS)])).toEqual([{ id: 'm', name: 'm', input: ['text'], reasoning: true, thinkingLevelMap: QWEN_MAP, compat: QWEN_COMPAT }]);
    const [withNone] = routerModelsToWrite([], [model({ kind: 'levels', levels: ['low', 'high'], none: true })]);
    expect(withNone!['thinkingLevelMap']).toEqual({ off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  });

  it('writes the enable_thinking switch, and no thinking for a template without either', () => {
    expect(routerModelsToWrite([], [model({ kind: 'switch' })])).toEqual([{ id: 'm', name: 'm', input: ['text'], reasoning: true, thinkingLevelMap: SWITCH_MAP, compat: { thinkingFormat: 'qwen-chat-template' } }]);
    expect(routerModelsToWrite([], [model({ kind: 'none' })])).toEqual([{ id: 'm', name: 'm', input: ['text'], reasoning: false }]);
  });

  it('takes back only the kwargs a levels entry wrote, so hand-written ones and other compat stay through every change', () => {
    const handWritten = { id: 'm', name: 'Mine', reasoning: true, thinkingLevelMap: SWITCH_MAP, compat: { supportsDeveloperRole: false, chatTemplateKwargs: { preserve_thinking: true, enable_thinking: true } } };
    const [levels] = routerModelsToWrite([handWritten], [model(QWEN_LEVELS)]);
    expect(levels!['compat']).toEqual({ supportsDeveloperRole: false, chatTemplateKwargs: { preserve_thinking: true, ...EFFORT_KWARGS }, supportsReasoningEffort: false, thinkingFormat: 'chat-template' });
    const [toSwitch] = routerModelsToWrite([levels], [model({ kind: 'switch' })]);
    expect(toSwitch).toMatchObject({ name: 'Mine', reasoning: true, thinkingLevelMap: SWITCH_MAP });
    expect(toSwitch!['compat']).toEqual({ supportsDeveloperRole: false, supportsReasoningEffort: false, chatTemplateKwargs: { preserve_thinking: true }, thinkingFormat: 'qwen-chat-template' });
    const [toNone] = routerModelsToWrite([levels], [model({ kind: 'none' })]);
    expect(toNone).toEqual({ id: 'm', name: 'Mine', reasoning: false, input: ['text'], compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, chatTemplateKwargs: { preserve_thinking: true } } });
    const [plain] = routerModelsToWrite([{ id: 'm', name: 'm', reasoning: true, thinkingLevelMap: QWEN_MAP, compat: QWEN_COMPAT }], [model({ kind: 'none' })]);
    expect(plain).toEqual({ id: 'm', name: 'm', reasoning: false, input: ['text'], compat: { supportsReasoningEffort: false } });
  });

  it('keeps what an earlier load found for a model not loaded now', () => {
    const earlier = { id: 'm', name: 'm', input: ['text'], reasoning: true, thinkingLevelMap: QWEN_MAP, compat: QWEN_COMPAT };
    expect(routerModelsToWrite([earlier], [model()])).toEqual([earlier]);
  });
});
