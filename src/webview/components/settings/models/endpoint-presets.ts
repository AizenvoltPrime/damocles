import { FORM_APIS, USER_MODEL_PROVIDER_ID, type EndpointPreset, type FormApi } from '@shared/user-models';

/** What a preset fills into a new endpoint form; brand names are shown as written in every language. */
export interface PresetDefaults {
  readonly name: string;
  readonly baseUrl: string;
}

export const PRESET_DEFAULTS: Readonly<Record<EndpointPreset, PresetDefaults>> = {
  lmstudio: { name: 'LM Studio', baseUrl: 'http://localhost:1234/v1' },
  ollama: { name: 'Ollama', baseUrl: 'http://localhost:11434/v1' },
  vllm: { name: 'vLLM', baseUrl: 'http://localhost:8000/v1' },
  sglang: { name: 'SGLang', baseUrl: 'http://localhost:30000/v1' },
  llamacpp: { name: 'llama.cpp server', baseUrl: 'http://localhost:8080/v1' },
  litellm: { name: 'LiteLLM', baseUrl: 'http://localhost:4000/v1' },
  other: { name: '', baseUrl: '' },
};

/** The provider id a new endpoint of `preset` suggests: the preset's own id, numbered past the ids core reserves. */
export function suggestedProviderId(preset: EndpointPreset, reserved: readonly string[]): string {
  if (preset === 'other') return '';
  if (!reserved.includes(preset)) return preset;
  for (let n = 2; ; n++) {
    const candidate = `${preset}-${n}`;
    if (!reserved.includes(candidate) && USER_MODEL_PROVIDER_ID.test(candidate)) return candidate;
  }
}

const API_LABEL_KEYS: Readonly<Record<FormApi, string>> = {
  'openai-completions': 'openaiCompletions',
  'openai-responses': 'openaiResponses',
  'anthropic-messages': 'anthropicMessages',
  'google-generative-ai': 'googleGenerativeAi',
};

/** The form's name for an API; a hand-written definition's other chat API shows its pi id. */
export function apiLabel(api: string, t: (key: string) => string): string {
  return (FORM_APIS as readonly string[]).includes(api) ? t(`settingsModal.models.endpoint.apis.${API_LABEL_KEYS[api as FormApi]}`) : api;
}

/**
 * A token count as the design writes it: exact below 1,000, else in K or M, where a multiple of 1024 counts in units of 1024
 * ("128K" for 131,072) and any other count in thousands ("64K" for 64,000).
 */
export function tokenCount(tokens: number, t: (key: string, named: Record<string, unknown>) => string, locale: string): string {
  if (tokens < 1000) return new Intl.NumberFormat(locale).format(tokens);
  const decimal = tokens % 1024 === 0 ? (tokens / 1024) * 1000 : tokens;
  const format = (value: number): string => new Intl.NumberFormat(locale, { maximumFractionDigits: value < 10 ? 1 : 0 }).format(value);
  const kilo = decimal / 1000;
  if (Number(kilo.toFixed(kilo < 10 ? 1 : 0)) < 1000) return t('settingsModal.models.tokensK', { n: format(kilo) });
  return t('settingsModal.models.tokensM', { n: format(decimal / 1_000_000) });
}

/** How long the catalog search waits after the last keystroke before it asks core. */
export const CATALOG_SEARCH_DEBOUNCE_MS = 240;

export function newRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
