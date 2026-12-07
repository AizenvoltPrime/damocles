import type { ClassifierModelRef, ClassifierProvider, ModelInfo } from './types/settings';
import { DEFAULT_MODELS, migrateLegacyModelValue } from './types/constants';

export const MEMORY_JUDGE_SETTING = 'damocles.memory.judge';
export const MEMORY_JUDGE_EFFORT_SETTING = 'damocles.memory.judgeEffort';
export const MEMORY_INJECT_RERANK_SETTING = 'damocles.memory.rerank.injectMode';

/** Whether a `damocles.memory.rerank.injectMode` value turns the injection rerank on; any other value, a typo included, is off. */
export function injectRerankBlocking(value: unknown): boolean {
  return value === 'blocking';
}

/** Every classifier provider, Automatic's (`CLASSIFIER_MODELS`) first and in its order. */
export const CLASSIFIER_PROVIDERS: readonly ClassifierProvider[] = ['typesafe', 'openrouter', 'openai', 'github-copilot', 'opencode', 'opencode-go', 'baseten', 'radius'];

// No catalog model value may start with it, so a stored value names one judge.
const CLASSIFIER_CHOICE_PREFIX = 'classifier:';

/** The `damocles.memory.judge` value that chooses `ref`: `classifier:<provider>/<id>`. */
export function classifierChoice(ref: ClassifierModelRef): string {
  return `${CLASSIFIER_CHOICE_PREFIX}${ref.provider}/${ref.id}`;
}

/** The classifier model a `damocles.memory.judge` value chooses, or undefined for Automatic, a model or an unknown provider. */
export function forcedClassifierOf(choice: string): ClassifierModelRef | undefined {
  if (!choice.startsWith(CLASSIFIER_CHOICE_PREFIX)) return undefined;
  const rest = choice.slice(CLASSIFIER_CHOICE_PREFIX.length);
  // a provider id has no `/`, a model id may (`~typesafe/jev-latest` on OpenRouter)
  const slash = rest.indexOf('/');
  const provider = rest.slice(0, slash);
  const id = rest.slice(slash + 1);
  if (slash <= 0 || id === '' || !(CLASSIFIER_PROVIDERS as readonly string[]).includes(provider)) return undefined;
  return { provider: provider as ClassifierProvider, id };
}

/** The classifier values earlier versions stored in `damocles.memory.judge`, and the value each one migrates to. */
export const LEGACY_MEMORY_JUDGE_CLASSIFIERS: Readonly<Record<string, string>> = {
  'jev-typesafe': classifierChoice({ provider: 'typesafe', id: 'jev-latest' }),
  'jev-openrouter': classifierChoice({ provider: 'openrouter', id: '~typesafe/jev-latest' }),
  'gpt-6-luna-classifier': classifierChoice({ provider: 'openai', id: 'gpt-6-luna' }),
  'decision-1-copilot': classifierChoice({ provider: 'github-copilot', id: 'microsoft-decision-1' }),
};

/** The judge a stored `damocles.memory.judge` value chooses, reading an earlier classifier value or a retired model id as its successor. */
export function memoryJudgeChoiceOf(stored: string): string {
  return Object.hasOwn(LEGACY_MEMORY_JUDGE_CLASSIFIERS, stored) ? LEGACY_MEMORY_JUDGE_CLASSIFIERS[stored]! : migrateLegacyModelValue(stored);
}

/**
 * Whether `choice` is a `damocles.memory.judge` value: Automatic (''), a classifier choice of a classifier provider, a
 * catalog model or one of `userModels`. Whether pi's catalog holds a chosen classifier is decided when the judge resolves.
 */
export function isKnownMemoryJudgeChoice(choice: string, userModels: readonly ModelInfo[] = []): boolean {
  if (choice === '' || forcedClassifierOf(choice) !== undefined) return true;
  return DEFAULT_MODELS.some((model) => model.value === choice) || userModels.some((model) => model.value === choice);
}
