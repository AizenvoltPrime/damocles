import { beforeAll, describe, expect, it } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import { englishText } from '../../../../shared/localized-text';
import { loadPiAi } from '../../pi-loader';
import type { SidecarEntry, UserModelsApplied } from '../definitions-store';
import { buildUserModelsState, piProviderErrors, userModelInfos, type UserModelsStateInputs } from '../state';
import { l } from '../../../l10n';

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

const entry = (over: Partial<SidecarEntry> = {}): SidecarEntry => ({
  location: { kind: 'thisComputer' },
  baseUrlAtWrite: 'http://127.0.0.1:1234/v1',
  preset: 'lmstudio',
  secretHeaderNames: [],
  keyless: false,
  toolCalling: {},
  ...over,
});

const provider = (over: Record<string, unknown> = {}) => ({
  name: 'LM Studio',
  baseUrl: 'http://127.0.0.1:1234/v1',
  api: 'openai-completions',
  models: [{ id: 'qwen3-32b', name: 'Qwen3 32B' }, { id: 'gemma-3-12b', name: 'Gemma 3 12B' }],
  ...over,
});

// An emoji ZWJ sequence, a tab and a right-to-left override, as the file holds them and as a view shows them.
const SHOWN_PROVIDER = { raw: 'Team \u{1F469}\u200D\u{1F4BB}\tLab \u202Eexe.txt', escaped: 'Team \u{1F469}\\u200d\u{1F4BB}\\u0009Lab \\u202eexe.txt' };
const SHOWN_MODEL = { raw: 'Coder \u{1F468}\u200D\u{1F52C}\tv2 \u202Efdp.exe', escaped: 'Coder \u{1F468}\\u200d\u{1F52C}\\u0009v2 \\u202efdp.exe' };

function applied(providers: Record<string, Record<string, unknown>>, sidecar: Record<string, SidecarEntry>, over: Partial<UserModelsApplied> = {}): UserModelsApplied {
  return { config: { providers }, sidecar: { providers: sidecar, shown: {} }, providerErrors: new Map(), stale: [], changed: false, ...over } as UserModelsApplied;
}

function piModel(provider: string, id: string): Model<Api> {
  return { id, name: id, provider, api: 'openai-completions', baseUrl: 'http://127.0.0.1:1234/v1', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096 } as Model<Api>;
}

const inputs = (over: Partial<UserModelsStateInputs> = {}): UserModelsStateInputs => ({
  chatApis: ['openai-completions'],
  builtinIds: new Set(['anthropic', 'openai']),
  extensionIds: new Set(['my-extension']),
  apiKeyStored: () => false,
  headerStored: () => false,
  scope: { kind: 'thisComputer' },
  locations: { hosts: [] },
  piModel,
  piErrors: new Map(),
  builtins: [],
  piProviders: { rows: [] },
  extensionProviders: [],
  routerSummary: () => undefined,
  ...over,
});

describe('buildUserModelsState', () => {
  it('keeps the location of fresh metadata', () => {
    const state = buildUserModelsState(applied({ lmstudio: provider() }, { lmstudio: entry() }), inputs());
    expect(state.providers[0]).toMatchObject({ id: 'lmstudio', managed: true, location: { kind: 'thisComputer' }, preset: 'lmstudio' });
    expect(state.locationReset).toBeUndefined();
  });

  it('reads a stale entry as direct and unmanaged, and names it in the reset notice', () => {
    const state = buildUserModelsState(applied({ lmstudio: provider(), vllm: provider({ name: 'vLLM' }) }, { lmstudio: entry(), vllm: entry({ preset: 'vllm' }) }, { stale: ['lmstudio'] }), inputs());
    expect(state.providers.find((p) => p.id === 'lmstudio')).toMatchObject({ managed: false, location: { kind: 'direct' } });
    expect(state.providers.find((p) => p.id === 'vllm')).toMatchObject({ managed: true, location: { kind: 'thisComputer' } });
    expect(state.locationReset?.providerIds).toEqual(['lmstudio']);
    expect(englishText(state.locationReset!.notice)).toBe('Location was reset for 1 provider because models.json changed outside Settings. It now runs from the computer that holds the file.');
  });

  it('counts several reset providers in the notice', () => {
    const state = buildUserModelsState(applied({ a: provider(), b: provider() }, { a: entry(), b: entry() }, { stale: ['a', 'b'] }), inputs());
    expect(englishText(state.locationReset!.notice)).toBe('Location was reset for 2 providers because models.json changed outside Settings. They now run from the computer that holds the file.');
  });

  it.each([
    ['a stored key', { apiKeyStored: () => true }, entry(), {}, 'keySaved', 'Key saved'],
    ['a keyless server', {}, entry({ keyless: true }), {}, 'noKeyNeeded', 'No key needed'],
    ['a key written in models.json', {}, undefined, { apiKey: '$LMSTUDIO_KEY' }, 'external', "Set in pi's configuration"],
    ['no key at all', {}, entry(), {}, 'notSetUp', 'Not set up'],
  ] as const)('shows %s', (_name, over, sidecarEntry, fileFields, kind, text) => {
    const state = buildUserModelsState(applied({ lmstudio: provider(fileFields) }, sidecarEntry ? { lmstudio: sidecarEntry } : {}), inputs(over));
    expect(state.providers[0]!.status.kind).toBe(kind);
    expect(englishText(state.providers[0]!.status.text)).toBe(text);
  });

  // The row agrees with syncUserModels, which applies no stored secret in any of these cases.
  it.each([
    ['a hand edit moved its address to another origin', provider({ baseUrl: 'http://192.168.1.20:1234/v1' }), entry({ secretHeaderNames: ['X-Secret'] }), {}],
    ['a hand edit reads its Location as Direct', provider({ baseUrl: 'http://127.0.0.1:1234/api/v1' }), entry({ secretHeaderNames: ['X-Secret'] }), { stale: ['lmstudio'] }],
    ['it has no sidecar entry', provider(), undefined, {}],
    ['the sidecar is unknown', provider(), undefined, { sidecar: undefined }],
  ] as const)('shows no saved key or stored secret header where %s', (_name, file, sidecarEntry, over) => {
    const state = buildUserModelsState(applied({ lmstudio: file }, sidecarEntry ? { lmstudio: sidecarEntry } : {}, over as Partial<UserModelsApplied>), inputs({ apiKeyStored: () => true, headerStored: () => true }));
    const row = state.providers[0]!;
    expect(row.status.kind).toBe('notSetUp');
    expect(row.apiKey).toBe('none');
    expect(row.headers.filter((header) => header.secret).every((header) => header.secret && !header.stored)).toBe(true);
  });

  it('shows a secret header as stored or not, never its value, and a plain header with its value', () => {
    const state = buildUserModelsState(
      applied({ lmstudio: provider({ headers: { 'X-Org': 'team' } }) }, { lmstudio: entry({ secretHeaderNames: ['X-Secret', 'X-Unset'] }) }),
      inputs({ headerStored: (_id, name) => name === 'X-Secret' }),
    );
    expect(state.providers[0]!.headers).toEqual([
      { name: 'X-Org', secret: false, value: 'team' },
      { name: 'X-Secret', secret: true, stored: true },
      { name: 'X-Unset', secret: true, stored: false },
    ]);
  });

  it('shows a plain header value pi reads literally as the text pi reads', () => {
    const state = buildUserModelsState(applied({ lmstudio: provider({ headers: { 'X-Note': '$!notepad', 'X-Price': '5$$USD' } }) }, { lmstudio: entry() }), inputs());
    expect(state.providers[0]!.headers).toEqual([
      { name: 'X-Note', secret: false, value: '!notepad' },
      { name: 'X-Price', secret: false, value: '5$USD' },
    ]);
  });

  // A save writes only plain headers into models.json, so a reference shown as a secret would be replaced by a stored literal.
  it('masks a credential header only where its value is the credential itself, never a reference pi resolves', () => {
    const models = [{ id: 'm', headers: { Authorization: 'Bearer ${MODEL_TOKEN}', 'X-Api-Key': 'sk-model' } }];
    const state = buildUserModelsState(applied({ lmstudio: provider({ headers: { Authorization: 'Bearer ${TOKEN}', 'X-Api-Key': 'sk-literal', Cookie: '!pass cookie' }, models }) }, { lmstudio: entry() }), inputs());
    expect(state.providers[0]!.headers).toEqual([
      { name: 'Authorization', secret: false, value: 'Bearer ${TOKEN}' },
      { name: 'X-Api-Key', secret: true, stored: false },
      { name: 'Cookie', secret: false, value: '!pass cookie' },
    ]);
    expect(state.providers[0]!.models[0]!.definition.headers).toEqual({ Authorization: 'Bearer ${MODEL_TOKEN}', 'X-Api-Key': '****' });
  });

  // syncUserModels applies them for the provider's own origin and withholds them from that model alone
  it('shows the saved key and stored secret headers of a provider one of whose models uses another origin', () => {
    const file = provider({ models: [{ id: 'far', baseUrl: 'https://gpu.example.com/v1' }, { id: 'near' }] });
    const row = buildUserModelsState(applied({ lmstudio: file }, { lmstudio: entry({ secretHeaderNames: ['X-Secret'] }) }), inputs({ apiKeyStored: () => true, headerStored: () => true })).providers[0]!;
    expect(row.status.kind).toBe('keySaved');
    expect(row.apiKey).toBe('stored');
    expect(row.headers).toContainEqual({ name: 'X-Secret', secret: true, stored: true });
    expect(row.models.map((model) => [model.id, model.ownAddress])).toEqual([['far', 'gpu.example.com:443'], ['near', undefined]]);
  });

  it('says which models use an address of their own at another origin, where no stored key goes', () => {
    const models = [{ id: 'far', baseUrl: 'https://gpu.example.com:8443/v1' }, { id: 'near', baseUrl: 'http://127.0.0.1:1234/other' }, { id: 'plain' }];
    const rows = buildUserModelsState(applied({ lmstudio: provider({ models }) }, { lmstudio: entry() }), inputs()).providers[0]!.models;
    expect(rows.map((row) => [row.id, row.ownAddress])).toEqual([['far', 'gpu.example.com:8443'], ['near', undefined], ['plain', undefined]]);
  });

  it('manages no row while the sidecar is unknown or names a location this version cannot read', () => {
    const unknown = buildUserModelsState(applied({ lmstudio: provider() }, {}, { sidecar: undefined }), inputs());
    expect(unknown.providers[0]).toMatchObject({ managed: false, location: { kind: 'direct' } });
    const newer = buildUserModelsState(applied({ lmstudio: provider() }, { lmstudio: entry({ location: { kind: 'unknown' } }) }), inputs());
    expect(newer.providers[0]).toMatchObject({ managed: false, location: { kind: 'direct' } });
  });

  it.each(['toString', 'constructor', 'hasOwnProperty'])('builds a hand-written provider named %s as one without metadata', (id) => {
    const configured = applied({ [id]: provider() }, {});
    const state = buildUserModelsState(configured, inputs());
    expect(state.providers[0]).toMatchObject({ id, managed: false, location: { kind: 'direct' } });
    expect(userModelInfos(configured, new Set(), piModel).map((m) => m.value)).toEqual([`${id}/qwen3-32b`, `${id}/gemma-3-12b`]);
  });

  it('shows a user model\'s name and its provider\'s in the picker escaped as the Settings row shows them', () => {
    const configured = applied({ hand: provider({ name: SHOWN_PROVIDER.raw, models: [{ id: 'm', name: SHOWN_MODEL.raw }] }) }, {});
    const named = (providerId: string, id: string): Model<Api> => ({ ...piModel(providerId, id), name: SHOWN_MODEL.raw });
    const [info] = userModelInfos(configured, new Set(), named);
    expect(info).toMatchObject({ displayName: SHOWN_MODEL.escaped, origin: { providerName: SHOWN_PROVIDER.escaped } });
    expect(buildUserModelsState(configured, inputs({ piModel: named })).providers[0]!.name).toBe(info!.origin!.providerName);
  });

  it('lists a hand-written id holding "/" as not pickable, with the reason, and keeps its models out of the picker', () => {
    const configured = applied({ 'team/gpu': provider() }, {});
    const state = buildUserModelsState(configured, inputs());
    expect(state.providers[0]).toMatchObject({ id: 'team/gpu', pickable: false });
    expect(englishText(state.providers[0]!.notPickableReason!)).toBe('This provider id contains "/", so its models can\'t be picked. Rename it in models.json.');
    expect(userModelInfos(configured, new Set(), piModel)).toEqual([]);
  });

  it('lists no row for a built-in provider models.json changes, and reserves every taken id', () => {
    const state = buildUserModelsState(applied({ openai: provider(), lmstudio: provider() }, {}), inputs());
    expect(state.providers.map((p) => p.id)).toEqual(['lmstudio']);
    expect(state.reservedIds).toEqual(expect.arrayContaining(['anthropic', 'openai', 'my-extension', 'lmstudio']));
  });

  it('marks chat only only where the server reported no tool calling', () => {
    const configured = applied({ lmstudio: provider() }, { lmstudio: entry({ toolCalling: { 'qwen3-32b': 'yes', 'gemma-3-12b': 'no' } }) });
    const rows = buildUserModelsState(configured, inputs()).providers[0]!.models;
    expect(rows.map((m) => [m.value, m.toolCalling])).toEqual([['lmstudio/qwen3-32b', 'yes'], ['lmstudio/gemma-3-12b', 'no']]);
    const infos = userModelInfos(configured, new Set(), piModel);
    expect(infos.map((m) => [m.value, m.toolCalling])).toEqual([['lmstudio/qwen3-32b', undefined], ['lmstudio/gemma-3-12b', 'no']]);
  });

  it('gives a router model the kind its sidecar entry holds, the preset id escaped, and none once the entry is stale', () => {
    const router = provider({ models: [{ id: 'qwen' }, { id: 'unsloth/Qwen-GGUF:Q4_K_M' }, { id: 'hand-added' }] });
    const routerKinds = { qwen: { type: 'preset' as const }, 'unsloth/Qwen-GGUF:Q4_K_M': { type: 'preset-repo' as const, preset: SHOWN_MODEL.raw } };
    const configured = applied({ home: router }, { home: entry({ router: 'llama.cpp', routerKinds }) });
    expect(userModelInfos(configured, new Set(), piModel).map((m) => [m.value, m.routerKind])).toEqual([
      ['home/qwen', { type: 'preset' }],
      ['home/unsloth/Qwen-GGUF:Q4_K_M', { type: 'preset-repo', preset: SHOWN_MODEL.escaped }],
      ['home/hand-added', undefined],
    ]);
    const stale = applied({ home: router }, { home: entry({ router: 'llama.cpp', routerKinds }) }, { stale: ['home'] });
    expect(userModelInfos(stale, new Set(), piModel).every((m) => m.routerKind === undefined)).toBe(true);
  });

  it('marks no model chat only on a server that reported no capabilities', () => {
    const configured = applied({ lmstudio: provider() }, { lmstudio: entry() });
    expect(buildUserModelsState(configured, inputs()).providers[0]!.models.every((m) => m.toolCalling === undefined)).toBe(true);
    expect(userModelInfos(configured, new Set(), piModel).every((m) => m.toolCalling === undefined)).toBe(true);
  });

  it('puts a rule error and pi\'s own error on the provider\'s row, with the action its kind takes', () => {
    const configured = applied({ lmstudio: provider(), hand: provider() }, { lmstudio: entry() }, { providerErrors: new Map([['lmstudio', l('Add at least one model.')]]) });
    const state = buildUserModelsState(configured, inputs({ piErrors: new Map([['hand', 'No API specified for model "codestral-2".']]) }));
    expect(state.providers.find((p) => p.id === 'lmstudio')?.error).toMatchObject({ action: 'edit' });
    const hand = state.providers.find((p) => p.id === 'hand')!.error!;
    expect(hand.action).toBe('openFile');
    expect(englishText(hand.message)).toBe('No API specified for model "codestral-2".');
  });

  // A save refuses an address holding any of these, so the masked form is never written back.
  it('masks a user name, password, query and fragment in the provider\'s address and in each model\'s own', () => {
    const models = [{ id: 'far', baseUrl: 'https://bob:pw-model@gw.example.com/v2?key=q-model#frag-model' }, { id: 'plain', baseUrl: 'https://gw.example.com/v3' }];
    const state = buildUserModelsState(applied({ gw: provider({ baseUrl: 'https://alice:pw-user@gw.example.com/v1?api_key=q-user#frag-user', models }) }, {}), inputs());
    const row = state.providers[0]!;
    for (const leak of ['alice', 'pw-user', 'q-user', 'frag-user', 'bob', 'pw-model', 'q-model', 'frag-model']) expect(JSON.stringify(row)).not.toContain(leak);
    expect(row.baseUrl).toBe('https://****:****@gw.example.com/v1?****#****');
    expect(row.models.map((model) => (model.definition as { baseUrl?: string }).baseUrl)).toEqual(['https://****:****@gw.example.com/v2?****#****', 'https://gw.example.com/v3']);
    const queryOnly = buildUserModelsState(applied({ gw: provider({ baseUrl: 'https://gw.example.com/v1?api_key=q-user' }) }, {}), inputs());
    expect(queryOnly.providers[0]!.baseUrl).toBe('https://gw.example.com/v1?****');
  });

  // The form saves `formName` and `definition` back, so escaping them would write the escapes into models.json.
  it('escapes control, bidi and zero-width characters in the names it shows and pi\'s error, and keeps the form\'s names as the file holds them', () => {
    const configured = applied({ hand: provider({ name: SHOWN_PROVIDER.raw, models: [{ id: 'm', name: SHOWN_MODEL.raw }] }) }, {});
    const row = buildUserModelsState(configured, inputs({ piErrors: new Map([['hand', 'No API specified for model "x\u202E".']]) })).providers[0]!;
    expect(row.name).toBe(SHOWN_PROVIDER.escaped);
    expect(row.formName).toBe(SHOWN_PROVIDER.raw);
    expect(row.models[0]!.name).toBe(SHOWN_MODEL.escaped);
    expect(row.models[0]!.definition.name).toBe(SHOWN_MODEL.raw);
    expect(englishText(row.error!.message)).toBe('No API specified for model "x\\u202e".');
  });

  it('gives the form the id as the name of a provider whose file entry has none, and shows a model without a name by its id', () => {
    const row = buildUserModelsState(applied({ hand: provider({ name: undefined, models: [{ id: 'm\u202E' }] }) }, {}), inputs()).providers[0]!;
    expect(row.formName).toBe('hand');
    expect(row.models[0]!.name).toBe('m\\u202e');
    expect(row.models[0]!.definition.name).toBeUndefined();
  });

  it('passes the file error through', () => {
    const fileError = { line: 4, column: 5, message: l('Expected a comma or a closing brace.'), detail: l('Line {0}, column {1}: {2}', 4, 5, l('Expected a comma or a closing brace.')) };
    expect(buildUserModelsState(applied({}, {}, { fileError }), inputs()).fileError).toEqual(fileError);
  });
});

describe('piProviderErrors', () => {
  it('splits pi\'s error text per provider', () => {
    const text = 'Provider "a": No API specified for model "x".\n\nProvider "b": Missing baseUrl.\nSecond line.';
    expect(piProviderErrors(text, ['a', 'b'])).toEqual(new Map([['a', 'No API specified for model "x".'], ['b', 'Missing baseUrl.\nSecond line.']]));
    expect(piProviderErrors(undefined, ['a'])).toEqual(new Map());
  });

  // pi writes the id as it is, so only the ids of the file tell where a quoted one ends.
  it('finds the error of a hand-written id holding a quote, and of one another id begins', () => {
    const text = 'Provider "team "gpu"": Missing baseUrl.\n\nProvider "team": No API specified for model "x".';
    expect(piProviderErrors(text, ['team', 'team "gpu"'])).toEqual(new Map([['team "gpu"', 'Missing baseUrl.'], ['team', 'No API specified for model "x".']]));
  });
});
