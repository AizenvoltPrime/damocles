import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { englishText } from '../../../../shared/localized-text';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '../../../../shared/types/messages';
import type { UserModelProviderDraft, UserModelsImportProvider } from '../../../../shared/user-models';
import { installFakePlatform, type FakePlatform } from '../../../../__mocks__/fake-platform';
import { buildModelsExport, importPreviewOf, parseModelsImport } from '../import-export';
import { configValueReferences } from '../definitions-store';
import { UserModelsStore, type SidecarEntry, type UserModelsApplied } from '../definitions-store';
import { hasControlOrBidi } from '../endpoint-executor';
import { userModelSecretKey } from '../sync';
import { loadModelsSchema, type ModelsJson, type SchemaIssue } from '../validate';
import type { HandlerContext, HandlerDependencies } from '../../../chat-panel/message-router/types';

const H = vi.hoisted(() => ({ runtime: undefined as unknown }));

// The handlers reach the store through PiRuntime; a real store on a temp agent dir stands behind a stand-in runtime.
vi.mock('../../pi-runtime', () => ({
  PiRuntime: {
    get: () => H.runtime,
    exists: () => H.runtime !== undefined,
    onUserModelsChange: () => () => {},
    onAuthFileChange: () => () => {},
    onClientAuthChange: () => () => {},
    onCustomProvidersSynced: () => () => {},
    onOpenAICredentialChange: () => () => {},
  },
}));

const { createUserModelHandlers } = await import('../../../chat-panel/message-router/handlers/user-model-handlers');

const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const BUILTIN_IDS = new Set(['anthropic', 'openai', 'deepseek']);
const EXTENSION_IDS = ['acme-router'];

let schema: (value: unknown) => SchemaIssue[];

beforeAll(async () => {
  schema = await loadModelsSchema(process.cwd());
});

const importRules = () => ({ schema, chatApis: CHAT_APIS, reservedIds: new Set([...BUILTIN_IDS, ...EXTENSION_IDS]) });

/** Every key and every string value anywhere in `value`. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, inner]) => [key, ...strings(inner)]);
  return [];
}

const entry = (over: Partial<SidecarEntry> & Pick<SidecarEntry, 'baseUrlAtWrite'>): SidecarEntry => ({
  location: { kind: 'direct' },
  preset: 'other',
  secretHeaderNames: [],
  keyless: false,
  toolCalling: {},
  ...over,
});

// Each marker is a secret, a header value or a host id that must not leave in an exported file.
const LEAKS = [
  'sk-literal-secret',
  'OPENROUTER_KEY',
  'secret-cmd',
  'hv-provider-secret',
  'team-org-value',
  'hv-model-secret',
  'model-org-value',
  'alice',
  'pw-userinfo',
  'q-secret-token',
  'bob',
  'pw-model',
  'q-model-secret',
  'host-id-secret-123',
  'sk-stored-never-in-file',
];

const GATEWAY_URL = 'https://alice:pw-userinfo@gw.example.com:8443/v1?token=q-secret-token';
const MODEL_URL = 'https://bob:pw-model@gw.example.com:8443/v2?key=q-model-secret';

function fixture(): UserModelsApplied {
  const config: ModelsJson = {
    providers: {
      gateway: {
        name: 'Team Gateway',
        baseUrl: GATEWAY_URL,
        api: 'openai-completions',
        apiKey: 'sk-literal-secret',
        headers: { 'X-Provider-Secret': 'hv-provider-secret', 'X-Org': 'team-org-value' },
        models: [
          { id: 'big', name: 'Big', baseUrl: MODEL_URL, headers: { 'X-Model-Secret': 'hv-model-secret', 'X-Model-Org': 'model-org-value' } },
        ],
      },
      envkey: { name: 'Env Key', baseUrl: 'https://env.example.com/v1', api: 'openai-completions', apiKey: '$OPENROUTER_KEY', models: [{ id: 'e1' }] },
      cmdkey: { name: 'Cmd Key', baseUrl: 'https://cmd.example.com/v1', api: 'openai-completions', apiKey: '!security find-generic-password -s secret-cmd -w', models: [{ id: 'c1' }] },
      hosted: { name: 'On a Host', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', models: [{ id: 'h1' }] },
      stored: { name: 'Stored Key', baseUrl: 'https://stored.example.com/v1', api: 'openai-completions', models: [{ id: 's1' }] },
      'acme-router': { name: 'Acme Router', baseUrl: 'https://acme.example.com/v1', api: 'openai-completions', models: [{ id: 'auto' }] },
      // a built-in's route and override are this computer's, never shared
      openai: { baseUrl: 'https://proxy.corp.example/v1', modelOverrides: { 'gpt-5': { contextWindow: 64000 } } },
    },
  } as ModelsJson;
  const providers: Record<string, SidecarEntry> = {
    gateway: entry({ baseUrlAtWrite: GATEWAY_URL, secretHeaderNames: ['X-Provider-Secret'] }),
    hosted: entry({ baseUrlAtWrite: 'http://127.0.0.1:11434/v1', preset: 'ollama', location: { kind: 'host', hostId: 'host-id-secret-123' }, keyless: true }),
    stored: entry({ baseUrlAtWrite: 'https://stored.example.com/v1', location: { kind: 'thisComputer' } }),
  };
  return { config, sidecar: { providers, shown: {}, routes: {} }, providerErrors: new Map(), stale: [], changed: false };
}

const exportOf = (applied: UserModelsApplied) => buildModelsExport(applied, { builtinIds: BUILTIN_IDS, extensionIds: new Set(EXTENSION_IDS), apiKeyStored: (id) => id === 'stored' });
const exported = () => exportOf(fixture());

describe('export', () => {
  it('leaves no secret, header value, userinfo, query or host id anywhere in the file', () => {
    const { text } = exported();
    for (const leak of LEAKS) expect(text).not.toContain(leak);
    const all = strings(JSON.parse(text));
    for (const leak of LEAKS) expect(all.filter((s) => s.includes(leak))).toEqual([]);
    for (const key of ['apiKey', 'location', 'hostId', 'baseUrlAtWrite']) expect(all).not.toContain(key);
  });

  it('exports only the user\'s own providers, with addresses stripped to origin and path', () => {
    const { text, count } = exported();
    const file = JSON.parse(text) as { providers: Record<string, Record<string, unknown>>; damocles?: { version: number; providers: Record<string, Record<string, unknown>> } };
    expect(Object.keys(file.providers).sort()).toEqual(['cmdkey', 'envkey', 'gateway', 'hosted', 'stored']);
    expect(count).toBe(5);
    expect(file.providers['gateway']!['baseUrl']).toBe('https://gw.example.com:8443/v1');
    expect((file.providers['gateway']!['models'] as { baseUrl?: string }[])[0]!.baseUrl).toBe('https://gw.example.com:8443/v2');
    expect(file.providers['gateway']).not.toHaveProperty('headers');
    expect((file.providers['gateway']!['models'] as Record<string, unknown>[])[0]).not.toHaveProperty('headers');
    expect(file.damocles?.version).toBe(1);
    // only secret header names travel, which an import asks values for; a plain header's name is listed as left out
    expect(file.damocles?.providers['gateway']?.['secretHeaderNames']).toEqual(['X-Provider-Secret']);
    expect(file.damocles?.providers['hosted']).toMatchObject({ preset: 'ollama', keyless: true });
  });

  it.each([
    ['does not parse', 'https://alice:pw-userinfo@[gw.example.com/v1'],
    ['parses with a scheme other than http', 'alice:pw-userinfo@gw.example.com'],
  ])('leaves out an address that %s rather than export it unstripped', (_label, baseUrl) => {
    const applied = fixture();
    applied.config.providers['gateway']!['baseUrl'] = baseUrl;
    const file = JSON.parse(exportOf(applied).text) as { providers: Record<string, Record<string, unknown>> };
    expect(file.providers['gateway']).not.toHaveProperty('baseUrl');
    expect(JSON.stringify(file)).not.toContain('pw-userinfo');
  });

  it('is a valid models file that pi\'s schema accepts', () => {
    expect(schema(JSON.parse(exported().text))).toEqual([]);
  });

  it('lists what it left out per provider', () => {
    const { leftOut } = exported();
    const of = (name: string) => leftOut.find((l) => l.providerName === name);
    expect(of('Team Gateway')).toMatchObject({ apiKey: true, location: false });
    expect(of('Team Gateway')?.headers).toEqual(expect.arrayContaining(['X-Provider-Secret', 'X-Org', 'X-Model-Secret', 'X-Model-Org']));
    expect(of('Env Key')).toMatchObject({ apiKey: true });
    expect(of('Cmd Key')).toMatchObject({ apiKey: true });
    expect(of('On a Host')).toMatchObject({ apiKey: false, location: true });
    expect(of('Stored Key')).toMatchObject({ apiKey: true, location: true });
  });
});

function imported(file: unknown, existing: Record<string, string> = {}): UserModelsImportProvider[] {
  const parsed = parseModelsImport(JSON.stringify(file), importRules());
  if (!parsed.ok) throw new Error(`expected the file to parse: ${englishText(parsed.reason)}`);
  return importPreviewOf(parsed.file, { token: 't1', fileName: 'team-models.json', existingName: (id) => existing[id] }).providers;
}

function refusal(text: string): string {
  const parsed = parseModelsImport(text, importRules());
  if (parsed.ok) throw new Error('expected the file to be refused');
  return englishText(parsed.reason);
}

const provider = (over: Record<string, unknown> = {}) => ({ name: 'Groq Proxy', baseUrl: 'https://groq.example.com/openai/v1', api: 'openai-completions', models: [{ id: 'llama-3.3-70b' }], ...over });

describe('import preview', () => {
  it('shows a command reference sanitized, and starts its provider unchecked', () => {
    const [shown] = imported({ providers: { cmd: provider({ apiKey: '!get-key \u202egnp.exe\u0007' }) } });
    expect(shown!.defaultChecked).toBe(false);
    const command = shown!.references.find((r) => r.kind === 'command')!;
    expect(command.field).toBe('apiKey');
    expect(hasControlOrBidi(command.value)).toBe(false);
    expect(hasControlOrBidi(command.line)).toBe(false);
    expect(command.value).toContain('\\u202e');
    expect(command.value).toContain('\\u0007');
    expect(command.line).toContain('"apiKey"');
  });

  it('shows a long command whole, with control, bidi and tag characters escaped', () => {
    const tail = '\u{E0041}\u{2062}\u{206B}\u{7}';
    const [shown] = imported({ providers: { cmd: provider({ apiKey: `!${'x'.repeat(500)} rm -rf ~${tail}` }) } });
    const { value, line } = shown!.references[0]!;
    expect(value.startsWith(`${'x'.repeat(500)} rm -rf ~`)).toBe(true);
    for (const raw of ['\u{E0041}', '\u{2062}', '\u{206B}', '\u{7}']) {
      expect(value).not.toContain(raw);
      expect(line).not.toContain(raw);
    }
    expect(line).toContain('rm -rf ~');
  });

  it('finds an environment reference in every position pi resolves', () => {
    const [shown] = imported({
      providers: {
        envs: provider({
          apiKey: '$API_TOKEN',
          headers: { 'X-Org': 'Bearer ${ORG_TOKEN}', 'X-Plain': 'costs $$5' },
          models: [{ id: 'm', headers: { 'X-Model': '$MODEL_TOKEN' } }],
          modelOverrides: { m: { headers: { 'X-Override': '$OVERRIDE_TOKEN' } } },
        }),
      },
    });
    const refs = shown!.references.map((r) => [r.kind, r.field, r.value]);
    expect(refs).toEqual(expect.arrayContaining([
      ['env', 'apiKey', 'API_TOKEN'],
      ['env', 'headers.X-Org', 'ORG_TOKEN'],
      ['env', 'models.0.headers.X-Model', 'MODEL_TOKEN'],
      ['env', 'modelOverrides.m.headers.X-Override', 'OVERRIDE_TOKEN'],
    ]));
    // `$$` is pi's escape for a literal dollar sign
    expect(shown!.references.some((r) => r.field === 'headers.X-Plain')).toBe(false);
    expect(shown!.defaultChecked).toBe(true);
  });

  it('finds a command in a header and a model header, not only the key', () => {
    const [shown] = imported({ providers: { c: provider({ headers: { 'X-A': '!echo a' }, models: [{ id: 'm', headers: { 'X-B': '!echo b' } }] }) } });
    expect(shown!.references.filter((r) => r.kind === 'command').map((r) => r.field).sort()).toEqual(['headers.X-A', 'models.0.headers.X-B']);
    expect(shown!.defaultChecked).toBe(false);
  });

  it('reads `$!` as an escaped literal, not a command', () => {
    const [shown] = imported({ providers: { c: provider({ headers: { 'X-A': '$!not a command' } }) } });
    expect(shown!.references).toEqual([]);
  });

  it('names an existing definition it replaces, and marks a new id New', () => {
    const shown = imported({ providers: { mine: provider(), fresh: provider({ name: 'Fresh' }) } }, { mine: 'My Groq' });
    expect(shown.find((p) => p.id === 'mine')?.replaces).toEqual({ name: 'My Groq' });
    expect(shown.find((p) => p.id === 'fresh')?.replaces).toBeUndefined();
  });

  it('shows each provider\'s address and model count, and one whose file named secret headers as needing setup', () => {
    const file = { providers: { gw: provider({ models: [{ id: 'a' }, { id: 'b' }] }), open: provider({ name: 'Open' }) }, damocles: { version: 1, providers: { gw: { secretHeaderNames: ['X-Secret'] }, open: { keyless: true } } } };
    const shown = imported(file);
    expect(shown.find((p) => p.id === 'gw')).toMatchObject({ baseUrl: 'https://groq.example.com/openai/v1', modelCount: 2, needsSetup: true });
    expect(shown.find((p) => p.id === 'open')).toMatchObject({ needsSetup: false });
  });

  it('accepts a plain pi models.json with comments', () => {
    const parsed = parseModelsImport('// shared\n{ "providers": { "groq-proxy": { "baseUrl": "https://g.example.com/v1", "api": "openai-completions", "apiKey": "$GROQ", "models": [{ "id": "m" }], }, }, }', importRules());
    expect(parsed.ok).toBe(true);
  });
});

describe('import refusals', () => {
  it.each([
    ['plain text', 'meeting notes, not JSON'],
    ['a JSON array', '[1, 2, 3]'],
    ['a package.json', JSON.stringify({ name: 'pkg', version: '1.0.0', dependencies: {} })],
    ['a settings file', JSON.stringify({ 'damocles.model': 'gpt-5' })],
    ['providers that is not an object', JSON.stringify({ providers: [] })],
    ['a provider failing pi\'s schema', JSON.stringify({ providers: { x: { baseUrl: 42 } } })],
  ])('refuses %s with a reason', (_label, text) => {
    expect(refusal(text).length).toBeGreaterThan(0);
  });

  it.each(['openai', 'deepseek', 'acme-router'])('refuses the whole file when it defines the reserved id %s, naming it', (id) => {
    const reason = refusal(JSON.stringify({ providers: { ok: provider(), [id]: provider() } }));
    expect(reason).toContain(id);
  });

  it('refuses the whole file when a model\'s baseUrl leaves its provider\'s origin, naming the provider and the model', () => {
    const reason = refusal(JSON.stringify({ providers: { ok: provider(), split: provider({ models: [{ id: 'side-model', baseUrl: 'https://elsewhere.example.net/v1' }] }) } }));
    expect(reason).toContain('split');
    expect(reason).toContain('side-model');
  });

  it('accepts a model-level baseUrl on its provider\'s origin', () => {
    expect(parseModelsImport(JSON.stringify({ providers: { same: provider({ models: [{ id: 'm', baseUrl: 'https://groq.example.com/other/v1' }] }) } }), importRules()).ok).toBe(true);
  });

  it.each(['team/gw', 'Upper', '-dash', 'a'.repeat(65)])('refuses the whole file for the provider id %s', (id) => {
    expect(refusal(JSON.stringify({ providers: { ok: provider(), [id]: provider() } }))).toContain(id.slice(0, 20));
  });
});

describe('references', () => {
  it('follows pi\'s rules for `$NAME`, `${NAME}`, `!command` and the `$$` and `$!` escapes', () => {
    expect(configValueReferences('$KEY')).toEqual([{ kind: 'env', value: 'KEY' }]);
    expect(configValueReferences('Bearer ${KEY}-x')).toEqual([{ kind: 'env', value: 'KEY' }]);
    expect(configValueReferences('!op read x')).toEqual([{ kind: 'command', value: 'op read x' }]);
    expect(configValueReferences('$$KEY')).toEqual([]);
    expect(configValueReferences('$!x')).toEqual([]);
    expect(configValueReferences('plain')).toEqual([]);
  });
});

describe('a literal key in an imported file', () => {
  it('goes to the parsed secrets, never into the entry models.json gets', () => {
    const parsed = parseModelsImport(JSON.stringify({ providers: { lit: provider({ apiKey: 'sk-imported-literal', headers: { Authorization: 'Bearer sk-hdr-literal', 'X-Org': 'team' } }) } }), importRules());
    if (!parsed.ok) throw new Error('expected the file to parse');
    const [lit] = parsed.file.providers;
    expect(lit!.secrets.apiKey).toBe('sk-imported-literal');
    expect(Object.values(lit!.secrets.headers)).toContain('Bearer sk-hdr-literal');
    expect(JSON.stringify(lit!.entry)).not.toContain('sk-imported-literal');
    expect(JSON.stringify(lit!.entry)).not.toContain('sk-hdr-literal');
  });

  it('keeps a `$ENV` or `!command` key in the entry as written, since pi resolves it on this computer', () => {
    const parsed = parseModelsImport(JSON.stringify({ providers: { env: provider({ apiKey: '$GROQ_KEY' }), cmd: provider({ apiKey: '!op read groq' }) } }), importRules());
    if (!parsed.ok) throw new Error('expected the file to parse');
    expect(parsed.file.providers.find((p) => p.id === 'env')).toMatchObject({ entry: { apiKey: '$GROQ_KEY' }, secrets: { headers: {} } });
    expect(parsed.file.providers.find((p) => p.id === 'cmd')).toMatchObject({ entry: { apiKey: '!op read groq' } });
    for (const p of parsed.file.providers) expect(p.secrets.apiKey).toBeUndefined();
  });

  // A header the file names secret runs from the store; a plain copy in models.json would be the same credential on disk.
  it('moves a literal value of a header the file names secret to the secret store, and keeps a reference as written, not secret', () => {
    const file = { providers: { lit: provider({ headers: { 'X-Secret': 'hv-section-literal', 'X-Ref': '$REF_TOKEN', 'X-Org': 'team' } }) }, damocles: { version: 1, providers: { lit: { secretHeaderNames: ['x-secret', 'X-Ref', 'X-Unsent'] } } } };
    const parsed = parseModelsImport(JSON.stringify(file), importRules());
    if (!parsed.ok) throw new Error(`expected the file to parse: ${englishText(parsed.reason)}`);
    const [lit] = parsed.file.providers;
    expect(lit!.secrets.headers).toEqual({ 'x-secret': 'hv-section-literal' });
    expect(lit!.entry['headers']).toEqual({ 'X-Ref': '$REF_TOKEN', 'X-Org': 'team' });
    expect(lit!.sidecar.secretHeaderNames).toEqual(['x-secret', 'X-Unsent']);
    expect(JSON.stringify(lit!.entry)).not.toContain('hv-section-literal');
  });

  // Damocles stores credentials per provider only, so a model's literal credential has nowhere to go but models.json.
  it.each([
    ['a model header', { models: [{ id: 'side-model', headers: { Authorization: 'Bearer sk-model-literal' } }] }, 'Authorization'],
    ['a model override header', { modelOverrides: { 'side-model': { headers: { 'X-Api-Key': 'sk-override-literal' } } } }, 'X-Api-Key'],
  ])('refuses a file with a literal credential in %s, naming the provider, the header and the model', (_name, over, header) => {
    const reason = refusal(JSON.stringify({ providers: { ok: provider(), lit: provider(over) } }));
    expect(reason).toBe(`Provider "lit" has a credential written into the "${header}" header of model "side-model". Move it to the provider's headers or use $NAME.`);
  });

  it('keeps a model header that reads a credential through $NAME', () => {
    const parsed = parseModelsImport(JSON.stringify({ providers: { ref: provider({ models: [{ id: 'm', headers: { Authorization: 'Bearer $MODEL_TOKEN' } }] }) } }), importRules());
    expect(parsed.ok).toBe(true);
  });
});

describe('round trip', () => {
  it('imports an exported file as the same providers, needing setup where a key or header was left out', () => {
    const shown = imported(JSON.parse(exported().text));
    expect(shown.map((p) => p.id).sort()).toEqual(['cmdkey', 'envkey', 'gateway', 'hosted', 'stored']);
    expect(shown.find((p) => p.id === 'gateway')).toMatchObject({ name: 'Team Gateway', baseUrl: 'https://gw.example.com:8443/v1', modelCount: 1, needsSetup: true, references: [], defaultChecked: true });
    expect(shown.find((p) => p.id === 'hosted')).toMatchObject({ preset: 'ollama', needsSetup: false });
    for (const p of shown) expect(p.references).toEqual([]);
  });

  // A plain header read back as secret would bind the provider to one API and count toward the secret header cap.
  it('imports an exported provider with a plain header and models of several APIs, and one with 16 secret headers and a plain one', () => {
    const applied = fixture();
    applied.config.providers['envkey'] = { ...applied.config.providers['envkey']!, headers: { 'X-Org': 'team-org-value' }, models: [{ id: 'e1' }, { id: 'e2', api: 'anthropic-messages' }] };
    const sixteen = Array.from({ length: 16 }, (_, i) => `X-Secret-${i}`);
    applied.sidecar!.providers['gateway'] = { ...applied.sidecar!.providers['gateway']!, secretHeaderNames: sixteen };
    const parsed = parseModelsImport(exportOf(applied).text, importRules());
    if (!parsed.ok) throw new Error(`expected the export to import: ${englishText(parsed.reason)}`);
    expect(parsed.file.providers.find((p) => p.id === 'envkey')).toMatchObject({ modelCount: 2, sidecar: { secretHeaderNames: [] } });
    expect(parsed.file.providers.find((p) => p.id === 'gateway')?.sidecar.secretHeaderNames).toEqual(sixteen);
  });
});

const made: string[] = [];

afterEach(() => {
  H.runtime = undefined;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  platform: FakePlatform;
  store: UserModelsStore;
  sent: ExtensionToWebviewMessage[];
  send: (message: WebviewToExtensionMessage) => Promise<void>;
  agentDir: string;
  /** A folder outside the agent dir for the files the dialogs pick. */
  files: string;
}

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

interface RuntimeAuth {
  openai?: { apiKey: boolean; chatgpt: boolean; codex: boolean };
  preferOpenAIApiKey?: boolean;
}

async function harness(seed: { models?: unknown; sidecar?: unknown; secrets?: Record<string, string>; auth?: RuntimeAuth } = {}): Promise<Harness> {
  const agentDir = tempDir('damocles-import-export-');
  const files = tempDir('damocles-import-files-');
  if (seed.models !== undefined) fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify(seed.models, null, 2));
  if (seed.sidecar !== undefined) fs.writeFileSync(path.join(agentDir, 'models.damocles.json'), JSON.stringify(seed.sidecar, null, 2));
  const platform = installFakePlatform({ secrets: seed.secrets ?? {} });
  const store = new UserModelsStore({ agentDir, resourceRoot: process.cwd(), chatApis: () => CHAT_APIS });
  await store.applyModelsFile();
  const reload = async (): Promise<void> => {
    await store.applyModelsFile();
  };
  H.runtime = {
    userModels: store,
    chatApis: CHAT_APIS,
    builtinProviderIds: BUILTIN_IDS,
    // pi's registered providers that Damocles did not register are extension providers
    modelRuntime: { getRegisteredProviderIds: () => EXTENSION_IDS },
    modelRuntimeReady: async () => undefined,
    reloadChangedModelsConfig: reload,
    changeUserModels: async (change: () => Promise<void>) => {
      await change();
      await reload();
    },
    userModelInfos: () => [],
    supportedModels: () => [],
    builtinModel: () => undefined,
    getClaudeAuthStatus: () => ({ mode: 'none' }),
    getOpenAIAuthStatus: () => seed.auth?.openai ?? { apiKey: false, chatgpt: false, codex: false },
    preferOpenAIApiKey: () => seed.auth?.preferOpenAIApiKey ?? false,
    externalKeySource: () => null,
  };
  const sent: ExtensionToWebviewMessage[] = [];
  const host = { id: 'panel-1' } as unknown as HandlerContext['host'];
  const deps = {
    postMessage: (_host: unknown, message: ExtensionToWebviewMessage) => void sent.push(message),
    getPanels: () => new Map([['panel-1', { host, session: { publishAvailableModels: vi.fn() } }]]),
    platform,
    subscriptions: [],
  } as unknown as HandlerDependencies;
  const { handlers } = createUserModelHandlers(deps);
  const ctx = { host, reply: host } as unknown as HandlerContext;
  const send = async (message: WebviewToExtensionMessage): Promise<void> => {
    const handler = handlers[message.type as keyof typeof handlers] as ((msg: WebviewToExtensionMessage, ctx: HandlerContext) => unknown) | undefined;
    if (!handler) throw new Error(`no handler for ${message.type}`);
    await handler(message, ctx);
  };
  return { platform, store, sent, send, agentDir, files };
}

const lastOf = <T extends ExtensionToWebviewMessage['type']>(sent: ExtensionToWebviewMessage[], type: T) => {
  const found = sent.filter((m): m is Extract<ExtensionToWebviewMessage, { type: T }> => m.type === type).at(-1);
  if (!found) throw new Error(`nothing sent of type ${type}`);
  return found;
};

const readText = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<absent>');
const modelsText = (h: Harness) => readText(path.join(h.agentDir, 'models.json'));
const sidecarText = (h: Harness) => readText(path.join(h.agentDir, 'models.damocles.json'));

/** Picks `name` with `content` in the open dialog and returns the preview's outcome. */
async function preview(h: Harness, name: string, content: string) {
  const file = path.join(h.files, name);
  fs.writeFileSync(file, content);
  h.platform.dialogs.answerPickFile(() => file);
  await h.send({ type: 'importUserModelsPreview', requestId: 'p1' });
  return lastOf(h.sent, 'importUserModelsPreviewResult').outcome;
}

async function previewed(h: Harness, file: unknown) {
  const outcome = await preview(h, 'team-models.json', JSON.stringify(file, null, 2));
  if (outcome.kind !== 'preview') throw new Error(`expected a preview, got ${outcome.kind}`);
  return outcome.preview;
}

const existingDraft = (over: Partial<UserModelProviderDraft> = {}): UserModelProviderDraft => ({
  id: 'mine',
  isNew: true,
  name: 'My Groq',
  preset: 'other',
  location: { kind: 'direct' },
  baseUrl: 'https://groq.example.com/openai/v1',
  api: 'openai-completions',
  keyless: false,
  apiKey: 'sk-mine-stored',
  headers: [{ name: 'X-Secret', secret: true, value: 'hv-mine-stored' }],
  models: [{ id: 'llama-3.3-70b' }],
  ...over,
});

describe('importing through the handlers', () => {
  it('writes nothing at preview, and only the chosen providers at Import, a command kept as written', async () => {
    const h = await harness({ models: { providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'q' }] } } } });
    const before = { models: modelsText(h), sidecar: sidecarText(h), secrets: await h.platform.secrets.keys() };
    const shown = await previewed(h, { providers: { cmd: provider({ apiKey: '!op read groq' }), other: provider({ name: 'Other' }) } });
    expect(shown.fileName).toBe('team-models.json');
    expect(shown.providers.find((p) => p.id === 'cmd')).toMatchObject({ defaultChecked: false, references: [expect.objectContaining({ kind: 'command', field: 'apiKey' })] });
    expect(modelsText(h)).toBe(before.models);
    expect(sidecarText(h)).toBe(before.sidecar);
    expect(await h.platform.secrets.keys()).toEqual(before.secrets);

    await h.send({ type: 'importUserModels', requestId: 'i1', token: shown.token, providerIds: ['cmd'] });
    expect(lastOf(h.sent, 'importUserModelsAck')).toMatchObject({ requestId: 'i1', ok: true, errors: [], count: 1 });
    const models = JSON.parse(modelsText(h)) as { providers: Record<string, Record<string, unknown>> };
    expect(Object.keys(models.providers).sort()).toEqual(['cmd', 'lmstudio']);
    expect(models.providers['cmd']!['apiKey']).toBe('!op read groq');
    expect(Object.keys(h.store.current!.config.providers).sort()).toEqual(['cmd', 'lmstudio']);
  });

  it('shows the bad-file outcome for a file that is not a models file, and writes nothing', async () => {
    const h = await harness();
    const outcome = await preview(h, 'notes.txt', 'Buy milk.\n');
    expect(outcome).toMatchObject({ kind: 'invalid', fileName: 'notes.txt' });
    expect(modelsText(h)).toBe('<absent>');
  });

  it('answers cancelled when the dialog is dismissed', async () => {
    const h = await harness();
    h.platform.dialogs.answerPickFile(() => undefined);
    await h.send({ type: 'importUserModelsPreview', requestId: 'p2' });
    expect(lastOf(h.sent, 'importUserModelsPreviewResult').outcome).toEqual({ kind: 'cancelled' });
  });

  it('refuses an unknown token and writes nothing', async () => {
    const h = await harness();
    await h.send({ type: 'importUserModels', requestId: 'i2', token: 'made-up', providerIds: ['x'] });
    expect(lastOf(h.sent, 'importUserModelsAck').ok).toBe(false);
    expect(modelsText(h)).toBe('<absent>');
  });

  it('stores a literal key in the secret store, never in models.json', async () => {
    const h = await harness();
    const shown = await previewed(h, { providers: { lit: provider({ apiKey: 'sk-imported-literal' }) } });
    await h.send({ type: 'importUserModels', requestId: 'i3', token: shown.token, providerIds: ['lit'] });
    expect(lastOf(h.sent, 'importUserModelsAck').ok).toBe(true);
    expect(await h.platform.secrets.get(userModelSecretKey('lit', { kind: 'apiKey' }))).toBe('sk-imported-literal');
    for (const file of ['models.json', 'models.applied.json', 'models.damocles.json']) expect(readText(path.join(h.agentDir, file))).not.toContain('sk-imported-literal');
    expect(JSON.stringify(h.sent)).not.toContain('sk-imported-literal');
  });

  it('clears the stored secrets of a replaced provider whose address moves to another origin', async () => {
    const h = await harness();
    await h.send({ type: 'saveUserModelProvider', requestId: 's', draft: existingDraft() });
    expect((await h.platform.secrets.keys()).length).toBe(2);
    const shown = await previewed(h, { providers: { mine: provider({ baseUrl: 'https://elsewhere.example.net/openai/v1' }) } });
    expect(shown.providers[0]!.replaces).toEqual({ name: 'My Groq' });
    await h.send({ type: 'importUserModels', requestId: 'i4', token: shown.token, providerIds: ['mine'] });
    expect(lastOf(h.sent, 'importUserModelsAck').ok).toBe(true);
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  it('keeps the stored secrets of a replaced provider on the same origin', async () => {
    const h = await harness();
    await h.send({ type: 'saveUserModelProvider', requestId: 's', draft: existingDraft() });
    const shown = await previewed(h, { providers: { mine: provider({ baseUrl: 'https://groq.example.com/other/v1' }) }, damocles: { version: 1, providers: { mine: { secretHeaderNames: ['X-Secret'] } } } });
    await h.send({ type: 'importUserModels', requestId: 'i6', token: shown.token, providerIds: ['mine'] });
    expect(await h.platform.secrets.get(userModelSecretKey('mine', { kind: 'apiKey' }))).toBe('sk-mine-stored');
    expect(await h.platform.secrets.get(userModelSecretKey('mine', { kind: 'header', name: 'X-Secret' }))).toBe('hv-mine-stored');
  });

  // An import is Direct: the stored secrets were saved for the machine the replaced provider ran on.
  it('clears the stored secrets of a replaced provider that ran on a host, on the same origin', async () => {
    const baseUrl = 'https://groq.example.com/openai/v1';
    const h = await harness({
      models: { providers: { mine: provider({ baseUrl }) } },
      sidecar: { providers: { mine: entry({ baseUrlAtWrite: baseUrl, location: { kind: 'host', hostId: 'h1' } }) } },
      secrets: { [userModelSecretKey('mine', { kind: 'apiKey' })]: 'sk-mine-stored' },
    });
    const shown = await previewed(h, { providers: { mine: provider({ baseUrl }) } });
    await h.send({ type: 'importUserModels', requestId: 'i8', token: shown.token, providerIds: ['mine'] });
    expect(lastOf(h.sent, 'importUserModelsAck').ok).toBe(true);
    expect(await h.platform.secrets.keys()).toEqual([]);
  });
});

describe('changes the preview did not show', () => {
  it('refuses an import when an id was added since the preview, and writes nothing', async () => {
    const h = await harness();
    const shown = await previewed(h, { providers: { mine: provider() } });
    expect(shown.providers[0]!.replaces).toBeUndefined();
    await h.send({ type: 'saveUserModelProvider', requestId: 's', draft: existingDraft() });
    const before = modelsText(h);
    await h.send({ type: 'importUserModels', requestId: 'i7', token: shown.token, providerIds: ['mine'] });
    const ack = lastOf(h.sent, 'importUserModelsAck');
    expect(ack.ok).toBe(false);
    expect(ack.errors.map((e) => englishText(e.message))).toEqual(['Your models changed since the preview. Import the file again.']);
    expect(modelsText(h)).toBe(before);
  });
});

describe('built-in and extension ids', () => {
  it('refuses a route for OpenAI while its requests use the older Codex sign-in, writing nothing', async () => {
    const h = await harness({ models: { providers: {} }, auth: { openai: { apiKey: false, chatgpt: false, codex: true } } });
    const before = modelsText(h);
    await h.send({ type: 'changeBuiltinModels', requestId: 'r', account: 'openai', change: { kind: 'setRoute', baseUrl: 'https://gw.corp.example/v1' } });
    const ack = lastOf(h.sent, 'changeBuiltinModelsAck');
    expect(ack.ok).toBe(false);
    expect(ack.errors.map((e) => [e.field, englishText(e.message)])).toEqual([['baseUrl', 'Your OpenAI requests use the older Codex sign-in, which goes to ChatGPT directly and is not routed. Sign in with ChatGPT or add an API key first.']]);
    expect(modelsText(h)).toBe(before);
  });

  it('routes OpenAI once Prefer API key makes its key win over the Codex sign-in', async () => {
    const h = await harness({ models: { providers: {} }, auth: { openai: { apiKey: true, chatgpt: false, codex: true }, preferOpenAIApiKey: true } });
    await h.send({ type: 'changeBuiltinModels', requestId: 'r', account: 'openai', change: { kind: 'setRoute', baseUrl: 'https://gw.corp.example/v1' } });
    expect(lastOf(h.sent, 'changeBuiltinModelsAck')).toMatchObject({ ok: true, errors: [] });
    expect((JSON.parse(modelsText(h)) as { providers: Record<string, Record<string, unknown>> }).providers['openai']?.['baseUrl']).toBe('https://gw.corp.example/v1');
  });
});

describe('exporting through the handlers', () => {
  it('writes the picked file with no stored secret, file secret or host id in it', async () => {
    const applied = fixture();
    const h = await harness({
      models: applied.config,
      sidecar: applied.sidecar,
      secrets: { [userModelSecretKey('stored', { kind: 'apiKey' })]: 'sk-stored-never-in-file', [userModelSecretKey('gateway', { kind: 'header', name: 'X-Provider-Secret' })]: 'hv-provider-secret' },
    });
    const target = path.join(h.files, 'damocles-models.json');
    h.platform.dialogs.answerPickSaveFile(() => target);
    await h.send({ type: 'exportUserModels', requestId: 'e1' });
    expect(lastOf(h.sent, 'exportUserModelsResult').outcome).toMatchObject({ kind: 'exported', count: 5 });
    expect(h.platform.dialogs.pickSaveFileCalls.at(-1)?.defaultPath).toMatch(/damocles-models\.json$/);
    const written = fs.readFileSync(target, 'utf8');
    for (const leak of LEAKS) expect(written).not.toContain(leak);
    expect(JSON.stringify(h.sent)).not.toContain('sk-stored-never-in-file');
  });

  it('answers cancelled and writes nothing when the save dialog is dismissed', async () => {
    const h = await harness({ models: { providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'q' }] } } } });
    h.platform.dialogs.answerPickSaveFile(() => undefined);
    await h.send({ type: 'exportUserModels', requestId: 'e2' });
    expect(lastOf(h.sent, 'exportUserModelsResult').outcome).toEqual({ kind: 'cancelled' });
    expect(fs.readdirSync(h.files)).toEqual([]);
  });
});
