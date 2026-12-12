import { beforeAll, describe, expect, it } from 'vitest';
import type { Api, Model } from '@earendil-works/pi-ai';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MODELS } from '../../../../shared/types/constants';
import type { ModelInfo } from '../../../../shared/types/settings';
import { loadPiAi } from '../../pi-loader';
import type { EndpointLocation } from '../../../../shared/user-models';
import { modelInfoFor, userModelInfo, userModelReasonText, withLocationReach } from '../model-info';
import { routerModelsToWrite } from '../definitions-store';

type Origin = NonNullable<ModelInfo['origin']>;

const origin: Origin = { kind: 'user', provider: 'lmstudio', providerName: 'LM Studio', preset: 'lmstudio' };
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

beforeAll(async () => {
  if (!(await loadPiAi())) throw new Error('pi-ai failed to load');
}, 60_000);

function piModel(over: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'qwen3-32b',
    name: 'Qwen3 32B',
    api: 'openai-completions',
    provider: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    reasoning: false,
    input: ['text'],
    cost: FREE,
    contextWindow: 32768,
    maxTokens: 4096,
    ...over,
  } as Model<Api>;
}

describe('userModelInfo', () => {
  it('names the model by provider/id and pi\'s display name, at pi\'s context window', () => {
    const info = userModelInfo(piModel(), origin);
    expect(info).toMatchObject({ value: 'lmstudio/qwen3-32b', displayName: 'Qwen3 32B', contextWindow: 32768, origin });
  });

  it('escapes control, bidi and zero-width characters in the model\'s and the provider\'s names it shows', () => {
    const info = userModelInfo(piModel({ name: 'Coder \u{1F468}\u200D\u{1F52C}\tv2 \u202Efdp.exe' }), { ...origin, providerName: 'Team\u202E\t' });
    expect(info.displayName).toBe('Coder \u{1F468}\\u200d\u{1F52C}\\u0009v2 \\u202efdp.exe');
    expect(info.origin).toEqual({ ...origin, providerName: 'Team\\u202e\\u0009' });
  });

  it('keeps a model id holding "/" whole after the provider', () => {
    expect(userModelInfo(piModel({ id: 'qwen/qwen3-32b' }), origin).value).toBe('lmstudio/qwen/qwen3-32b');
  });

  it('marks a model with every price zero unpriced, and any non-zero price priced', () => {
    expect(userModelInfo(piModel(), origin).pricing).toBe('unpriced');
    expect(userModelInfo(piModel({ cost: { ...FREE, input: 0.5 } }), origin).pricing).toBe('priced');
    expect(userModelInfo(piModel({ cost: { ...FREE, cacheWrite: 0.1 } }), origin).pricing).toBe('priced');
  });

  it('takes a window pi does not know as the default window, as catalog models do, never zero', () => {
    expect(userModelInfo(piModel({ contextWindow: 0 }), origin).contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it('offers no effort on a model that does not reason', () => {
    const info = userModelInfo(piModel({ reasoning: false }), origin);
    expect(info.supportsEffort).toBeFalsy();
    expect(info.supportedEffortLevels ?? []).toEqual([]);
  });

  it('offers the effort levels pi supports for a reasoning model', () => {
    const info = userModelInfo(piModel({ reasoning: true }), origin);
    expect(info.supportsEffort).toBe(true);
    expect(info.supportedEffortLevels).toEqual(expect.arrayContaining(['low', 'medium', 'high']));
    expect(info.supportedEffortLevels).not.toContain('xhigh');
    expect(info.supportedEffortLevels).not.toContain('max');
  });

  it('follows the thinking level map: a null level is dropped, a mapped top level is added', () => {
    const info = userModelInfo(piModel({ reasoning: true, thinkingLevelMap: { low: null, xhigh: 'xhigh' } } as Partial<Model<Api>>), origin);
    expect(info.supportedEffortLevels).not.toContain('low');
    expect(info.supportedEffortLevels).toEqual(expect.arrayContaining(['medium', 'high', 'xhigh']));
  });

  it('offers exactly the levels a router model\'s template reports, with the thinking switch whether or not it renders "none"', () => {
    for (const none of [false, true]) {
      const [entry] = routerModelsToWrite([], [{ id: 'm', name: 'm', image: false, thinking: { kind: 'levels', levels: ['low', 'medium', 'xhigh'], none } }]);
      const info = userModelInfo(piModel({ reasoning: true, thinkingLevelMap: entry!['thinkingLevelMap'] } as Partial<Model<Api>>), origin);
      expect(info.supportedEffortLevels).toEqual(['low', 'medium', 'xhigh']);
      expect(info.thinkingAlwaysOn).toBeUndefined();
    }
  });

  it('marks thinking always on exactly when pi cannot turn it off', () => {
    expect(userModelInfo(piModel({ reasoning: true, thinkingLevelMap: { off: null } } as Partial<Model<Api>>), origin).thinkingAlwaysOn).toBe(true);
    expect(userModelInfo(piModel({ reasoning: true }), origin).thinkingAlwaysOn).toBeFalsy();
  });

  it('marks a model without image input, and only that one', () => {
    expect(userModelInfo(piModel({ input: ['text'] }), origin).imageInput).toBe(false);
    expect(userModelInfo(piModel({ input: ['text', 'image'] }), origin).imageInput).toBeUndefined();
  });

  it('carries chat only exactly when the server reported no tool calling', () => {
    expect(userModelInfo(piModel(), origin, 'no').toolCalling).toBe('no');
    expect(userModelInfo(piModel(), origin, 'yes').toolCalling).toBeUndefined();
    expect(userModelInfo(piModel(), origin).toolCalling).toBeUndefined();
  });
});

describe('modelInfoFor', () => {
  const userModel = () => userModelInfo(piModel(), origin);

  it('finds a user model by its value', () => {
    const user = userModel();
    expect(modelInfoFor('lmstudio/qwen3-32b', [user])).toBe(user);
  });

  it('answers the catalog entry on an exact catalog match, whatever the user list holds', () => {
    const catalog = DEFAULT_MODELS.find((m) => m.value.includes('/'))!;
    const user = userModel();
    const shadow = { ...user, value: catalog.value, displayName: 'Shadow' };
    expect(modelInfoFor(catalog.value, [shadow])).toBe(catalog);
    expect(modelInfoFor('claude-opus-5-5', [{ ...user, value: 'claude-opus-5-5' }])?.displayName).toBe('Opus 5.5');
  });

  it('answers nothing for a value neither lists', () => {
    expect(modelInfoFor('lmstudio/gone', [userModel()])).toBeUndefined();
  });
});

describe('withLocationReach', () => {
  const info = (provider: string): ModelInfo => ({ value: `${provider}/m`, displayName: 'm', description: '', origin: { kind: 'user', provider, providerName: provider } });
  const locations: Record<string, { location: EndpointLocation; api: string | undefined }> = {
    plain: { location: { kind: 'direct' }, api: 'openai-completions' },
    here: { location: { kind: 'thisComputer' }, api: 'openai-completions' },
    gpu: { location: { kind: 'host', hostId: 'h1' }, api: 'openai-completions' },
    nas: { location: { kind: 'host', hostId: 'h2' }, api: 'openai-completions' },
    bedrock: { location: { kind: 'host', hostId: 'h1' }, api: 'bedrock-converse-stream' },
    gem: { location: { kind: 'host', hostId: 'h1' }, api: 'google-generative-ai' },
    img: { location: { kind: 'host', hostId: 'h1' }, api: 'openrouter-images' },
  };
  const hosts = [{ id: 'h1', name: 'gpu-box', connected: true }, { id: 'h2', name: 'nas-box', connected: false }];
  const reached = (routes: boolean) => withLocationReach(Object.keys(locations).map(info), { locate: (provider) => locations[provider], routes, hosts });

  it('reaches a host\'s model through that host while it is connected, and gives the reasons a chat here cannot', () => {
    const [plain, here, gpu, nas, bedrock, gem, img] = reached(true);
    expect(plain).toEqual(info('plain'));
    expect(here).toEqual(info('here'));
    expect(gpu).toMatchObject({ reach: { message: 'Runs on {0}. This chat reaches it through {0}.', args: ['gpu-box'] }, reachChip: { message: 'Through {0}', args: ['gpu-box'] } });
    expect(gpu!.unavailable).toBeUndefined();
    expect(nas).toMatchObject({ unavailable: { reason: 'endpoint-host-offline' }, unavailableDetail: { host: 'nas-box', hostId: 'h2' } });
    expect(nas!.reach).toBeUndefined();
    expect(bedrock).toMatchObject({ unavailable: { reason: 'route-unsupported-api' }, unavailableDetail: { api: 'Amazon Bedrock' } });
    expect(gem).toMatchObject({ reachChip: { message: 'Through {0}', args: ['gpu-box'] } });
    expect(gem!.unavailable).toBeUndefined();
    // an image API's request is routed only on a built-in route, never through a host for a definition of this computer
    expect(img).toMatchObject({ unavailable: { reason: 'route-unsupported-api' }, unavailableDetail: { api: 'openrouter-images' } });
    expect(userModelReasonText(nas!)).toEqual({ message: '{0} is not connected', args: ['nas-box'] });
    expect(userModelReasonText(bedrock!)).toEqual({ message: '{0} models can\'t be reached through another machine', args: ['Amazon Bedrock'] });
    expect(userModelReasonText({ ...info('gem'), unavailable: { reason: 'route-unroutable-model-id' }, unavailableDetail: { field: 'tunedModels/t1' } })).toEqual({ message: 'Model id {0} can\'t be reached through another machine', args: ['tunedModels/t1'] });
  });

  it('marks every location but Direct needs-desktop where no host route exists', () => {
    const [plain, here, gpu] = reached(false);
    expect(plain!.unavailable).toBeUndefined();
    expect(here).toMatchObject({ unavailable: { reason: 'needs-desktop' } });
    expect(gpu).toMatchObject({ unavailable: { reason: 'needs-desktop' } });
    expect(userModelReasonText(gpu!)).toEqual({ message: 'Needs the Damocles desktop app' });
  });

  it('says a connected host whose Damocles predates the routed models needs an update, not that it is not connected', () => {
    const [old] = withLocationReach([info('old')], {
      locate: () => ({ location: { kind: 'host', hostId: 'h3' }, api: 'openai-completions' }),
      routes: true,
      hosts: [{ id: 'h3', name: 'old-box', connected: false, needsUpdate: true }],
    });
    expect(old).toMatchObject({ unavailable: { reason: 'needs-update' }, unavailableDetail: { host: 'old-box', hostId: 'h3' } });
    expect(userModelReasonText(old!)).toEqual({ message: 'Needs a newer Damocles on {0}', args: ['old-box'] });
  });
});
