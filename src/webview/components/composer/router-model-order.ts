import { isolated } from '@shared/bidi-isolate';
import type { ModelInfo } from '@shared/types/settings';
import { compareRouterModels, type RouterModelKind, type RouterOrderEntry } from '@shared/user-models';

// a group's values share its provider prefix, so they order as the model ids do
const orderEntry = (model: ModelInfo): RouterOrderEntry => ({
  id: model.value,
  loaded: model.routerState?.state === 'loaded' || model.routerState?.state === 'sleeping',
  ...(model.routerKind !== undefined ? { kind: model.routerKind } : {}),
});

/** A picker group's models in router order when any of them carries a router kind; any other group as listed. */
export function inRouterOrder(models: readonly ModelInfo[]): ModelInfo[] {
  if (!models.some((model) => model.routerKind !== undefined)) return [...models];
  return models.map((model) => ({ model, entry: orderEntry(model) })).sort((left, right) => compareRouterModels(left.entry, right.entry)).map(({ model }) => model);
}

/** pi's `llamaModelLabel`, localized, with the preset id marked for IsolatedText; undefined for a model of unknown source. */
export function routerKindTag(kind: RouterModelKind | undefined, t: (key: string, named?: Record<string, unknown>) => string): string | undefined {
  switch (kind?.type) {
    case 'preset':
      return t('composer.routerKind.preset');
    case 'models-dir':
      return t('composer.routerKind.modelsDir');
    case 'cache':
      return t('composer.routerKind.cache');
    case 'preset-repo':
      return t('composer.routerKind.presetRepo', { preset: isolated(kind.preset) });
    case 'preset-draft':
      return t('composer.routerKind.presetDraft', { preset: isolated(kind.preset) });
    default:
      return undefined;
  }
}
