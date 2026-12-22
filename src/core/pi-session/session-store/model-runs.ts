import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { catalogEntryOfPiModel } from '../../../shared/model-vendor';
import { DEFAULT_MODELS } from '../../../shared/types/constants';
import type { ModelInfo } from '../../../shared/types/settings';
import { splitUserModelValue } from '../pi-models';
import { modelInfoFor } from '../user-models';

/** The identity replies and model values are compared in: the catalog value, else `provider/id`. */
function modelKey(provider: string, modelId: string): string {
  return catalogEntryOfPiModel(provider, modelId)?.value ?? `${provider}/${modelId}`;
}

/** The `modelKey` of the replies a model value gets. It must read a value as `resolvePiModel` does. */
function keyOfModelValue(value: string): string {
  if (DEFAULT_MODELS.some((info) => info.value === value)) return value;
  const { provider, modelId } = splitUserModelValue(value) ?? { provider: 'anthropic', modelId: value };
  return modelKey(provider, modelId);
}

/**
 * The models that wrote the branch's replies before its latest switch to `currentModel`, oldest first, one per run of
 * consecutive replies: catalog values, `userModels` values, or pi's model id for a model in neither. Empty when no other
 * model replied. An errored or aborted reply is no run, since pi-ai never sends one to the next model. The list changes
 * only at a switch, or when the user lists or removes a model it names: a reply by `currentModel` extends the trailing run
 * this drops. A session file is untrusted input, so a malformed entry is skipped.
 */
export function earlierModelRuns(branch: readonly SessionEntry[], currentModel: string, userModels: readonly ModelInfo[] = []): string[] {
  const runs: { key: string; name: string }[] = [];
  for (const entry of branch) {
    const raw = entry as { type?: unknown; message?: { role?: unknown; provider?: unknown; model?: unknown; stopReason?: unknown } };
    const message = raw.type === 'message' ? raw.message : undefined;
    if (message?.role !== 'assistant' || typeof message.provider !== 'string' || typeof message.model !== 'string') continue;
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    const key = modelKey(message.provider, message.model);
    if (runs.at(-1)?.key !== key) runs.push({ key, name: modelInfoFor(key, userModels) ? key : message.model });
  }
  if (runs.at(-1)?.key === keyOfModelValue(currentModel)) runs.pop();
  // A retired OpenAI model on its key and on the ChatGPT sign-in has two keys and one name.
  return runs.map((run) => run.name).filter((name, i, names) => name !== names[i - 1]);
}
