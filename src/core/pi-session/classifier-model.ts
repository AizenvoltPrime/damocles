import type { ClassifierCredential, ClassifierModelInfo, ClassifierModelRef, ClassifierProvider, MemoryJudge, MemoryJudgeUnavailable } from '../../shared/types/settings';
import { CLASSIFIER_PROVIDERS } from '../../shared/memory-judge';
import { openaiRequestCredentialIsKey, type OpenAIAuthStatus } from './openai-auth';
import { httpStatusOf } from './http-status';
import { nodeSupportsPi } from './pi-loader';
import { log } from '../logger';

export type { ClassifierModelRef } from '../../shared/types/settings';
export { CLASSIFIER_PROVIDERS } from '../../shared/memory-judge';

export const JEV_VIA_TYPESAFE: ClassifierModelRef = { provider: 'typesafe', id: 'jev-latest' };
export const JEV_VIA_OPENROUTER: ClassifierModelRef = { provider: 'openrouter', id: '~typesafe/jev-latest' };
/** On OpenAI's Decisions API (pi-ai `openai-decisions`), which accepts only an API key. */
export const GPT_6_LUNA_CLASSIFIER: ClassifierModelRef = { provider: 'openai', id: 'gpt-6-luna' };

/** The environment variables pi reads as each provider's key (pi-ai 1.10.0 `providers/<id>.js`). */
export const CLASSIFIER_ENV_KEYS: Readonly<Record<ClassifierProvider, string>> = {
  typesafe: 'TYPESAFE_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  openai: 'OPENAI_API_KEY',
  'github-copilot': 'COPILOT_GITHUB_TOKEN',
  opencode: 'OPENCODE_API_KEY',
  'opencode-go': 'OPENCODE_API_KEY',
  baseten: 'BASETEN_API_KEY',
  radius: 'RADIUS_API_KEY',
};

/**
 * Automatic's classifiers, in its order. Every other classifier is only ever chosen: the contradiction thresholds were
 * calibrated on Jev, and GitHub does not price its decision models, so Automatic never spends a Copilot quota unasked.
 */
export const CLASSIFIER_MODELS: readonly ClassifierModelRef[] = [JEV_VIA_TYPESAFE, JEV_VIA_OPENROUTER, GPT_6_LUNA_CLASSIFIER];

/** The first classifier in preference order that is usable (credential, breaker and catalog model), else none. */
export function pickClassifierModel(isUsable: (ref: ClassifierModelRef) => boolean): ClassifierModelRef | null {
  return CLASSIFIER_MODELS.find(isUsable) ?? null;
}

/** Each classifier provider's classifier models as `modelsOf` lists them, providers in `CLASSIFIER_PROVIDERS` order. */
export function classifierModelsOf(modelsOf: (provider: ClassifierProvider) => readonly { id: string; name: string }[]): ClassifierModelInfo[] {
  return CLASSIFIER_PROVIDERS.flatMap((provider) => modelsOf(provider).map(({ id, name }) => ({ provider, id, name })));
}

/** The classifier models pi ships in its catalog, for the Memory judge before the model runtime exists; none when pi cannot load. */
export async function builtinClassifierModels(): Promise<ClassifierModelInfo[]> {
  if (!nodeSupportsPi()) return [];
  try {
    const { getBuiltinClassifierModels } = await import('@earendil-works/pi-ai/providers/all');
    return classifierModelsOf((provider) => getBuiltinClassifierModels(provider));
  } catch (err) {
    log('[PiLoader] pi-ai classifier catalog unavailable: %O', err);
    return [];
  }
}

/** The classifier providers pi-ai 1.10.0 signs in to beside taking a key (the `oauth` of `providers/openrouter.js` and `providers/radius.js`). */
const KEY_OR_SIGN_IN_PROVIDERS: ReadonlySet<ClassifierProvider> = new Set(['openrouter', 'radius']);

/**
 * Whether `provider`'s credential can serve a classifier. `configured` is pi's `hasConfiguredAuth` (or its
 * pre-start stand-in). OpenAI counts only while its request credential is an API key; GitHub Copilot takes a sign-in.
 */
export function classifierCredential(
  provider: ClassifierProvider,
  configured: (provider: ClassifierProvider) => boolean,
  openai: { status: Pick<OpenAIAuthStatus, 'apiKey' | 'chatgpt'>; preferApiKey: boolean },
): ClassifierCredential {
  if (provider === 'github-copilot') return configured(provider) ? 'ok' : 'signed-out';
  if (provider !== 'openai') return configured(provider) ? 'ok' : KEY_OR_SIGN_IN_PROVIDERS.has(provider) ? 'no-key-or-sign-in' : 'no-key';
  if (openaiRequestCredentialIsKey(openai.status, openai.preferApiKey, configured('openai'))) return 'ok';
  return openai.status.chatgpt ? 'chatgpt-active' : 'no-key';
}

/** A loggable cause for a failed classifier request, never including the response body. */
export function classifierFailureCause(errorMessage: string | undefined): string {
  if (!errorMessage) return 'no error message';
  const status = httpStatusOf(errorMessage);
  if (status !== undefined) return `HTTP ${status}`;
  if (/timed out/i.test(errorMessage)) return 'timeout';
  if (/did not return|returned an? (unexpected|invalid)/.test(errorMessage)) return 'malformed answers';
  return 'no HTTP response';
}

/** The model the memory judges run on: a classifier when one is usable, else the judge model; `forced` names a chosen judge that cannot run. */
export function memoryJudgeOf(
  classifier: ClassifierModelRef | null,
  judgeModel: { provider: string; id: string } | null,
  rejected: NonNullable<MemoryJudge['rejected']> = [],
  forced?: { choice: string; reason: MemoryJudgeUnavailable },
): MemoryJudge {
  const extra = rejected.length > 0 ? { rejected } : {};
  if (classifier) return { kind: 'classifier', via: classifier.provider, id: classifier.id, ...extra };
  if (judgeModel) return { kind: 'model', model: `${judgeModel.provider}/${judgeModel.id}`, ...extra };
  return { kind: 'none', ...(forced ? { forced } : {}), ...extra };
}
