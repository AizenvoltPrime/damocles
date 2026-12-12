import { beforeAll, describe, expect, it } from 'vitest';
import { englishText } from '../../../../shared/localized-text';
import { USER_MODEL_BOUNDS, type UserModelProviderDraft, type UserModelsFileError } from '../../../../shared/user-models';
import { baseUrlRefusal, loadModelsSchema, validateModelsText, validateProviderDraft, type ModelsRules, type SchemaIssue } from '../validate';
import { routerModelsToWrite, type UserModelsSidecar } from '../definitions-store';

const CHAT_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'mistral-conversations'];

let schema: (value: unknown) => SchemaIssue[];

beforeAll(async () => {
  schema = await loadModelsSchema(process.cwd());
});

const noSidecar: UserModelsSidecar = { providers: {}, shown: {}, routes: {} };
const rules = (sidecar: UserModelsSidecar = noSidecar): ModelsRules => ({ chatApis: CHAT_APIS, schema, sidecar });

function fileErrorOf(text: string, sidecar?: UserModelsSidecar): UserModelsFileError {
  const result = validateModelsText(text, rules(sidecar));
  if (result.ok) throw new Error('expected the text to be refused');
  return result.fileError;
}

const sidecarEntry = (secretHeaderNames: string[]) => ({
  location: { kind: 'direct' as const },
  baseUrlAtWrite: 'http://127.0.0.1:1234/v1',
  preset: 'lmstudio' as const,
  secretHeaderNames,
  keyless: false,
  toolCalling: {},
});

describe('validateModelsText', () => {
  it('accepts JSON with comments and trailing commas, and snapshots it as plain JSON', () => {
    const text = [
      '// my local servers',
      '{',
      '  "providers": {',
      '    /* LM Studio on this machine */',
      '    "lmstudio": {',
      '      "baseUrl": "http://127.0.0.1:1234/v1",',
      '      "api": "openai-completions",',
      '      "apiKey": "lm-studio",',
      '      "models": [{ "id": "qwen3-32b", "name": "Qwen3 32B", }],',
      '    },',
      '  },',
      '}',
    ].join('\n');
    const result = validateModelsText(text, rules());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.providers['lmstudio']).toMatchObject({ baseUrl: 'http://127.0.0.1:1234/v1', models: [{ id: 'qwen3-32b', name: 'Qwen3 32B' }] });
    expect(JSON.parse(result.snapshotText)).toEqual(result.config);
    expect(result.snapshotText).not.toContain('my local servers');
  });

  it('accepts a byte order mark', () => {
    expect(validateModelsText('\uFEFF{ "providers": {} }', rules()).ok).toBe(true);
  });

  it.each(['', '   \n', '// nothing yet\n'])('takes %j as an empty config', (text) => {
    const result = validateModelsText(text, rules());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.providers ?? {}).toEqual({});
  });

  it('names the line and column of a syntax error', () => {
    const text = ['{', '  "providers": {', '    "a": { "baseUrl": "http://127.0.0.1:1/v1" }', '    "b": {}', '  }', '}'].join('\n');
    const error = fileErrorOf(text);
    expect([error.line, error.column]).toEqual([4, 5]);
    expect(englishText(error.message).length).toBeGreaterThan(0);
    expect(englishText(error.detail)).toBe(`Line 4, column 5: ${englishText(error.message)}`);
  });

  it('refuses a file cut off mid-edit', () => {
    const error = fileErrorOf('{\n  "providers": {\n    "lmstudio": {\n      "baseUrl": "http://127.0.0.1:1234/v1",\n');
    expect(error.line).toBeGreaterThanOrEqual(4);
  });

  it('refuses what pi\'s schema refuses, at the offending line', () => {
    const text = ['{', '  "providers": {', '    "lmstudio": {', '      "baseUrl": 42,', '      "models": [{ "id": "m" }]', '    }', '  }', '}'].join('\n');
    expect(fileErrorOf(text).line).toBe(4);
  });

  it('refuses a model without an id', () => {
    const text = ['{', '  "providers": {', '    "lmstudio": {', '      "baseUrl": "http://127.0.0.1:1234/v1",', '      "api": "openai-completions",', '      "models": [{ "name": "No id" }]', '    }', '  }', '}'].join('\n');
    expect(fileErrorOf(text).line).toBe(6);
  });

  it('refuses an api pi does not register, listing every chat API it does', () => {
    const text = JSON.stringify({ providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'made-up-api', models: [{ id: 'm' }] } } }, null, 2);
    const detail = englishText(fileErrorOf(text).detail);
    for (const api of CHAT_APIS) expect(detail).toContain(api);
  });

  it('accepts any chat API pi registers, not only the four the form offers', () => {
    const text = JSON.stringify({ providers: { mistral: { baseUrl: 'https://api.mistral.ai', api: 'mistral-conversations', apiKey: '$MISTRAL_API_KEY', models: [{ id: 'm' }] } } });
    expect(validateModelsText(text, rules()).ok).toBe(true);
  });

  it('accepts a hand-written provider id holding "/", which Settings lists as not pickable', () => {
    const text = JSON.stringify({ providers: { 'team/gpu': { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'm' }] } } });
    expect(validateModelsText(text, rules()).ok).toBe(true);
  });

  // The id's secret store keys are URI-encoded, and a lone surrogate has no encoding.
  it('refuses a provider id holding a lone surrogate', () => {
    const text = '{"providers":{"p\\ud800":{"baseUrl":"http://127.0.0.1:1234/v1","api":"openai-completions","models":[{"id":"m"}]}}}';
    expect(validateModelsText(text, rules()).ok).toBe(false);
  });

  // pi loads JSON.parse(snapshotText), so a value JSON cannot carry (1e999 → null) would make pi drop every provider.
  it.each([
    ['a context window of 1e999', '{"providers":{"p":{"baseUrl":"http://127.0.0.1:1234/v1","api":"openai-completions","models":[{"id":"m","contextWindow":1e999}]}}}'],
    ['a cost of -1e999', '{"providers":{"p":{"baseUrl":"http://127.0.0.1:1234/v1","api":"openai-completions","models":[{"id":"m","cost":{"input":-1e999,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}'],
    ['providers only under __proto__', '{"__proto__":{"providers":{}}}'],
  ])('refuses %s, which the snapshot could not carry', (_name, text) => {
    expect(validateModelsText(text, rules()).ok).toBe(false);
  });

  it.each([
    ['effort levels', { kind: 'levels' as const, levels: ['low' as const, 'medium' as const, 'xhigh' as const], none: true }],
    ['the enable_thinking switch', { kind: 'switch' as const }],
    ['no thinking', { kind: 'none' as const }],
  ])('takes the entry discovery writes for a router model with %s, as pi\'s schema does', (_name, thinking) => {
    const models = routerModelsToWrite([], [{ id: 'qwen', name: 'qwen', context: 8192, image: true, thinking }]);
    const text = JSON.stringify({ providers: { home: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions', models } } });
    expect(validateModelsText(text, rules()).ok).toBe(true);
  });

  it('answers as config exactly what the snapshot holds', () => {
    const result = validateModelsText('{ "providers": { "p": { "baseUrl": "http://127.0.0.1:1234/v1", "api": "openai-completions", "models": [{ "id": "m", "contextWindow": 32768 }] } } }', rules());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config).toEqual(JSON.parse(result.snapshotText));
  });

  it.each([
    ['a null provider under a key holding a newline', '{"providers":{"a\\n":null}}'],
    ['a null model', '{"providers":{"a":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","models":[null]}}}'],
  ])('reports %s as a file error rather than throwing', (_name, text) => {
    expect(() => validateModelsText(text, rules())).not.toThrow();
    expect(validateModelsText(text, rules()).ok).toBe(false);
  });

  it('refuses models of several APIs on a provider with secret headers', () => {
    const provider = { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b', api: 'anthropic-messages' }] };
    const text = JSON.stringify({ providers: { lmstudio: provider } });
    expect(validateModelsText(text, rules({ providers: { lmstudio: sidecarEntry(['X-Secret']) }, shown: {}, routes: {} })).ok).toBe(false);
    expect(validateModelsText(text, rules()).ok).toBe(true);
  });

  // syncUserModels registers a located provider only for its one API, so mixed APIs there would refuse every model.
  it.each([
    ['on a host', { kind: 'host' as const, hostId: 'gpu-box' }],
    ['on this computer', { kind: 'thisComputer' as const }],
  ])('refuses models of several APIs on a provider located %s', (_name, location) => {
    const provider = { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'a' }, { id: 'b', api: 'anthropic-messages' }] };
    const text = JSON.stringify({ providers: { lmstudio: provider } }, null, 2);
    const located = { providers: { lmstudio: { ...sidecarEntry([]), location } }, shown: {}, routes: {} };
    expect(englishText(fileErrorOf(text, located).message)).toBe('Models of one provider must share one API when it has a location or secret headers.');
    expect(validateModelsText(JSON.stringify({ providers: { lmstudio: { ...provider, models: [{ id: 'a' }] } } }), rules(located)).ok).toBe(true);
  });

  // A stale entry reads as Direct, and a Location a newer Damocles wrote runs nowhere in this version, whatever its APIs.
  it.each([
    ['whose address moved since its Location was saved', 'http://192.168.1.20:1234/v1', { kind: 'host' as const, hostId: 'gpu-box' }],
    ['whose Location this version cannot read', 'http://127.0.0.1:1234/v1', { kind: 'unknown' as const }],
  ])('accepts models of several APIs on a provider %s', (_name, baseUrl, location) => {
    const text = JSON.stringify({ providers: { lmstudio: { baseUrl, api: 'openai-completions', models: [{ id: 'a' }, { id: 'b', api: 'anthropic-messages' }] } } });
    expect(validateModelsText(text, rules({ providers: { lmstudio: { ...sidecarEntry([]), location } }, shown: {}, routes: {} })).ok).toBe(true);
  });

  it(`refuses more than ${USER_MODEL_BOUNDS.secretHeaders} secret headers on a provider`, () => {
    const text = JSON.stringify({ providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', api: 'openai-completions', models: [{ id: 'a' }] } } });
    const names = (n: number) => Array.from({ length: n }, (_, i) => `X-Secret-${i}`);
    expect(validateModelsText(text, rules({ providers: { lmstudio: sidecarEntry(names(16)) }, shown: {}, routes: {} })).ok).toBe(true);
    expect(validateModelsText(text, rules({ providers: { lmstudio: sidecarEntry(names(17)) }, shown: {}, routes: {} })).ok).toBe(false);
  });
});

describe('baseUrlRefusal', () => {
  it.each(['http://127.0.0.1:1234/v1', 'https://gpu-box.example:8443/v1', 'http://localhost:11434/v1', 'http://[::1]:8000/v1'])('accepts %s', (url) => {
    expect(baseUrlRefusal(url)).toBeUndefined();
  });

  it.each([
    ['a username', 'http://user@127.0.0.1:1234/v1'],
    ['a password', 'http://user:hunter2@127.0.0.1:1234/v1'],
    ['an empty username with a password', 'http://:hunter2@127.0.0.1:1234/v1'],
    ['a query string', 'http://127.0.0.1:1234/v1?api_key=sk-123'],
    ['an ftp scheme', 'ftp://127.0.0.1/v1'],
    ['a file URL', 'file:///etc/passwd'],
    ['a javascript URL', 'javascript:alert(1)'],
    ['no scheme', '127.0.0.1:1234/v1'],
    ['text that is not a URL', 'not a url'],
    ['nothing', ''],
    ['a fragment', 'http://127.0.0.1:1234/v1#models'],
    ['a backslash', 'http:\\\\127.0.0.1:1234\\v1'],
    ['a tab inside', 'http://127.0.0.1:1234/v\t1'],
    ['a space inside', 'http://127.0.0.1:1234/my models/v1'],
  ])('refuses %s', (_name, url) => {
    expect(baseUrlRefusal(url)).toBeDefined();
  });

  it('asks for an http or https address', () => {
    expect(englishText(baseUrlRefusal('ftp://127.0.0.1/v1')!)).toBe('Enter an address that starts with http:// or https://.');
  });
});

describe('validateProviderDraft', () => {
  const draft = (over: Partial<UserModelProviderDraft> = {}): UserModelProviderDraft => ({
    id: 'lmstudio',
    isNew: true,
    name: 'LM Studio',
    preset: 'lmstudio',
    location: { kind: 'direct' },
    baseUrl: 'http://127.0.0.1:1234/v1',
    api: 'openai-completions',
    keyless: true,
    headers: [],
    models: [{ id: 'qwen3-32b', name: 'Qwen3 32B' }],
    ...over,
  });
  const owners: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', deepseek: 'DeepSeek', mine: 'My server' };
  const context = { chatApis: CHAT_APIS, idOwner: (id: string) => owners[id], exists: (id: string) => id === 'mine', secretHeaderStored: (name: string) => name === 'X-Stored' };
  const fields = (d: UserModelProviderDraft) => validateProviderDraft(d, context).map((error) => error.field);

  it('accepts a complete draft', () => {
    expect(validateProviderDraft(draft(), context)).toEqual([]);
  });

  it.each(['lmstudio-2', 'a.b_c', '0llama', 'x'.repeat(64)])('accepts the id %s', (id) => {
    expect(fields(draft({ id }))).not.toContain('id');
  });

  it.each(['LMStudio', 'lm/studio', '-lead', '.dot', '', 'x'.repeat(65), 'space id', 'ünï'])('refuses the id %j', (id) => {
    expect(fields(draft({ id }))).toContain('id');
  });

  it('refuses a new id a built-in provider or an existing definition holds', () => {
    expect(fields(draft({ id: 'openai' }))).toContain('id');
    const taken = validateProviderDraft(draft({ id: 'mine' }), context);
    expect(taken.map((error) => error.field)).toContain('id');
    expect(englishText(taken.find((error) => error.field === 'id')!.message)).toBe('This id is already used by My server.');
  });

  it('lets an existing provider keep its own id', () => {
    expect(fields(draft({ id: 'mine', isNew: false }))).not.toContain('id');
  });

  it.each(['http://user:pw@127.0.0.1:1234/v1', 'http://127.0.0.1:1234/v1?key=1', 'ftp://127.0.0.1/v1'])('refuses the base URL %s', (baseUrl) => {
    expect(fields(draft({ baseUrl }))).toContain('baseUrl');
  });

  it('asks for at least one model', () => {
    const errors = validateProviderDraft(draft({ models: [] }), context);
    expect(errors.map((error) => error.field)).toContain('models');
    expect(errors.map((error) => englishText(error.message))).toContain('Add at least one model.');
  });

  // A save writes ids trimmed, so two that differ only by spaces would become one id, of which pi keeps the last.
  it('refuses a model id that repeats another once trimmed', () => {
    expect(fields(draft({ models: [{ id: 'a' }, { id: 'a ' }] }))).toEqual(['models.1.id']);
  });

  it('refuses models of several APIs only when the provider has secret headers or a Location other than Direct', () => {
    const mixed = [{ id: 'a' }, { id: 'b', api: 'anthropic-messages' }];
    const message = 'Models of one provider must share one API when it has a location or secret headers.';
    const messages = (d: UserModelProviderDraft) => validateProviderDraft(d, context).map((error) => englishText(error.message));
    expect(validateProviderDraft(draft({ models: mixed }), context)).toEqual([]);
    expect(messages(draft({ models: mixed, headers: [{ name: 'X-Secret', secret: true, value: 's' }] }))).toContain(message);
    expect(messages(draft({ models: mixed, location: { kind: 'host', hostId: 'gpu-box' } }))).toContain(message);
    expect(messages(draft({ models: mixed, location: { kind: 'thisComputer' } }))).toContain(message);
  });

  it(`refuses more than ${USER_MODEL_BOUNDS.secretHeaders} secret headers`, () => {
    const secret = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `X-Secret-${i}`, secret: true as const, value: 'v' }));
    expect(fields(draft({ headers: secret(16) }))).toEqual([]);
    const errors = validateProviderDraft(draft({ headers: secret(17) }), context);
    expect(errors.map((error) => englishText(error.message))).toContain('A provider can have at most 16 secret headers.');
  });

  // Secret keys end the id at the first "/" (userModelSecretKey), so a "." in a secret header name reaches no other key.
  it('takes a secret header name holding "."', () => {
    expect(fields(draft({ headers: [{ name: 'x.apiKey', secret: true, value: 'v' }] })).some((field) => field?.startsWith('headers'))).toBe(false);
  });

  it.each([['a newline', 'qwen\n3'], ['a right-to-left override', 'qwen\u202e3'], ['a NUL', 'qwen\u00003']])('refuses a model id holding %s', (_name, id) => {
    expect(fields(draft({ models: [{ id }] })).some((field) => field?.startsWith('models'))).toBe(true);
  });

  it('does not count plain headers toward the secret header cap', () => {
    const plain = Array.from({ length: 20 }, (_, i) => ({ name: `X-Plain-${i}`, secret: false as const, value: 'v' }));
    expect(fields(draft({ headers: plain }))).not.toContain('headers');
  });

  it('refuses an api pi does not register', () => {
    expect(fields(draft({ api: 'made-up-api' }))).toContain('api');
  });

  it('keeps a stored secret header without a new value, and asks for a value it never stored', () => {
    expect(fields(draft({ isNew: false, id: 'mine', headers: [{ name: 'X-Stored', secret: true }] }))).toEqual([]);
    expect(fields(draft({ isNew: false, id: 'mine', headers: [{ name: 'X-New', secret: true }] })).some((field) => field?.startsWith('headers'))).toBe(true);
  });

  // An empty secret would go out as an empty credential header.
  it.each(['', '  '])('takes a secret header value of %j as none: asked for where none is stored', (value) => {
    expect(fields(draft({ headers: [{ name: 'X-New', secret: true, value }] }))).toEqual(['headers.0.value']);
    expect(fields(draft({ isNew: false, id: 'mine', headers: [{ name: 'X-New', secret: true, value }] }))).toEqual(['headers.0.value']);
    expect(fields(draft({ isNew: false, id: 'mine', headers: [{ name: 'X-Stored', secret: true, value }] }))).toEqual([]);
  });
});
