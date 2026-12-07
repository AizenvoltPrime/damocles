import { useI18n } from 'vue-i18n';
import { forcedClassifierOf } from '@shared/memory-judge';
import { ACCOUNT_PROVIDER_NAMES } from '@shared/settings-sections';
import { DEFAULT_MODELS } from '@shared/types/constants';
import type { ClassifierModelRef, ClassifierProvider, MemoryJudge } from '@shared/types/settings';
import { useSettingsStore } from '@/stores/useSettingsStore';

// Brands, shown as written in every language; copied from the `name` of pi's provider definitions, so a rename in pi needs a copy here.
const CLASSIFIER_PROVIDER_NAMES: Readonly<Record<ClassifierProvider, string>> = {
  typesafe: ACCOUNT_PROVIDER_NAMES.typesafe,
  openrouter: ACCOUNT_PROVIDER_NAMES.openrouter,
  openai: 'OpenAI',
  'github-copilot': ACCOUNT_PROVIDER_NAMES['github-copilot'],
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  baseten: 'Baseten',
  radius: 'Radius',
};

export interface MemoryJudgeNames {
  providerName: (provider: ClassifierProvider) => string;
  /** A classifier model as "<catalog name> on <provider>"; the id stands in for a name the catalog does not list. */
  classifierName: (ref: ClassifierModelRef) => string;
  /** A `damocles.memory.judge` value: a classifier's or listed model's name, else the value as stored. */
  choiceName: (choice: string) => string;
  /** The judge in the words that follow "Memory judge:". */
  judgeText: (judge: MemoryJudge) => string;
}

/** One set of names for the Memory judge select and its status lines, so a choice reads the same in both. */
export function useMemoryJudgeNames(): MemoryJudgeNames {
  const { t } = useI18n();
  const settings = useSettingsStore();

  const providerName = (provider: ClassifierProvider): string => CLASSIFIER_PROVIDER_NAMES[provider];

  function classifierName(ref: ClassifierModelRef): string {
    const listed = settings.classifierModels.find((model) => model.provider === ref.provider && model.id === ref.id);
    return t('settings.memoryJudge.classifierOn', { model: listed?.name ?? ref.id, provider: providerName(ref.provider) });
  }

  function choiceName(choice: string): string {
    const classifier = forcedClassifierOf(choice);
    if (classifier) return classifierName(classifier);
    return settings.availableModels.find((model) => model.value === choice)?.displayName ?? choice;
  }

  // `<provider>/<id>`: the value of a listed model outside the catalog (a user model, a built-in extra, an OpenRouter pick),
  // else a catalog model's pi value, whose id alone names it whether OpenAI serves it by key or ChatGPT.
  function judgeModelName(model: string): string {
    const id = model.slice(model.indexOf('/') + 1);
    const info = settings.availableModels.find((candidate) => candidate.value === model)
      ?? DEFAULT_MODELS.find((candidate) => (candidate.openaiModelId ?? candidate.value) === id);
    return info?.displayName ?? model;
  }

  function judgeText(judge: MemoryJudge): string {
    if (judge.kind === 'classifier') return classifierName({ provider: judge.via, id: judge.id });
    if (judge.kind === 'model') return judgeModelName(judge.model);
    if (judge.kind === 'unknown') return t('typesafe.memoryJudge.unknown');
    if (judge.forced) {
      return t('typesafe.memoryJudge.forcedNone', {
        choice: choiceName(judge.forced.choice),
        reason: t(`typesafe.memoryJudge.unavailable.${judge.forced.reason}`),
      });
    }
    return t('typesafe.memoryJudge.none');
  }

  return { providerName, classifierName, choiceName, judgeText };
}
