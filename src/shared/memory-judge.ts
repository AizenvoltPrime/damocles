import type { ClassifierProvider, ModelInfo } from './types/settings';
import { DEFAULT_MODELS } from './types/constants';

export const MEMORY_JUDGE_SETTING = 'damocles.memory.judge';
export const MEMORY_JUDGE_EFFORT_SETTING = 'damocles.memory.judgeEffort';
export const MEMORY_INJECT_RERANK_SETTING = 'damocles.memory.rerank.injectMode';

/** Whether a `damocles.memory.rerank.injectMode` value turns the injection rerank on; any other value, a typo included, is off. */
export function injectRerankBlocking(value: unknown): boolean {
  return value === 'blocking';
}

/**
 * The classifier choices of `damocles.memory.judge`, Automatic's (`CLASSIFIER_MODELS`) first and in its order, then those
 * only ever chosen. Each value must differ from every `DEFAULT_MODELS` value, which the setting also takes
 * (`gpt-6-luna` is the chat model).
 */
export const MEMORY_JUDGE_CLASSIFIERS: readonly { choice: string; provider: ClassifierProvider }[] = [
  { choice: 'jev-typesafe', provider: 'typesafe' },
  { choice: 'jev-openrouter', provider: 'openrouter' },
  { choice: 'gpt-6-luna-classifier', provider: 'openai' },
  { choice: 'decision-1-copilot', provider: 'github-copilot' },
];

/** The classifier provider a `damocles.memory.judge` value forces, or undefined for Automatic or a model. */
export function forcedClassifierOf(choice: string): ClassifierProvider | undefined {
  return MEMORY_JUDGE_CLASSIFIERS.find((entry) => entry.choice === choice)?.provider;
}

/** Whether `choice` is a `damocles.memory.judge` value: Automatic (''), a classifier choice, a catalog model or one of `userModels`. */
export function isKnownMemoryJudgeChoice(choice: string, userModels: readonly ModelInfo[] = []): boolean {
  if (choice === '' || forcedClassifierOf(choice) !== undefined) return true;
  return DEFAULT_MODELS.some((model) => model.value === choice) || userModels.some((model) => model.value === choice);
}
