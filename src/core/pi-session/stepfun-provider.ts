// StepFun is a pi base provider Damocles builds and installs itself, since pi ships none; docs/invariants.md "Agent auth store".
import type { Api, ApiKeyAuth, Model, Provider, ProviderStreams, createProvider as CreateProvider } from '@earendil-works/pi-ai';
import { STEPFUN_THINKING_LEVEL_MAP } from '../../shared/user-models';

export const STEPFUN_PROVIDER_ID = 'stepfun';

/** The step-plan subscription address; the Anthropic SDK appends `/v1/messages`. The pay-per-token API at `/v1` is another product. */
export const STEPFUN_BASE_URL = 'https://api.stepfun.ai/step_plan';

/** Cost 0: the step-plan subscription is a flat fee. */
export const STEPFUN_MODELS: readonly Model<Api>[] = [
  {
    id: 'step-5-preview',
    name: 'StepFun Step 5 Preview',
    api: 'anthropic-messages',
    provider: STEPFUN_PROVIDER_ID,
    baseUrl: STEPFUN_BASE_URL,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    compat: { forceAdaptiveThinking: true },
    thinkingLevelMap: STEPFUN_THINKING_LEVEL_MAP,
  },
];

export interface StepFunProviderParts {
  createProvider: typeof CreateProvider;
  anthropicMessagesApi: () => ProviderStreams;
}

// step_plan authenticates `Authorization: Bearer <key>`; an `apiKey` in the resolution would make the Anthropic SDK add `x-api-key` too.
const bearerKeyAuth: ApiKeyAuth = {
  name: 'StepFun API key',
  check: async ({ credential }) => (credential?.key ? { type: 'api_key', source: 'stored credential' } : undefined),
  resolve: async ({ credential, signal }) => {
    signal.throwIfAborted();
    return credential?.key ? { auth: { headers: { Authorization: `Bearer ${credential.key}` } }, source: 'stored credential' } : undefined;
  },
};

// step_plan rejects `thinking.budget_tokens`, and a models.json extra does not inherit Step 5's compat.
function adaptive<M extends Model<Api>>(model: M): M {
  const compat = model.compat as Record<string, unknown> | undefined;
  return compat?.['forceAdaptiveThinking'] === true ? model : { ...model, compat: { ...compat, forceAdaptiveThinking: true } };
}

/** pi's StepFun provider; install it with `ModelRuntime.registerNativeProvider`. */
export function stepfunProvider({ createProvider, anthropicMessagesApi }: StepFunProviderParts): Provider {
  const provider = createProvider({
    id: STEPFUN_PROVIDER_ID,
    name: 'StepFun',
    baseUrl: STEPFUN_BASE_URL,
    auth: { apiKey: bearerKeyAuth },
    models: STEPFUN_MODELS,
    api: anthropicMessagesApi(),
  });
  return {
    ...provider,
    stream: (model, context, options) => provider.stream(adaptive(model), context, options),
    streamSimple: (model, context, options) => provider.streamSimple(adaptive(model), context, options),
  };
}
