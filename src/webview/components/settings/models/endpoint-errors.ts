import { computed, inject, provide, ref, type ComputedRef, type InjectionKey, type Ref } from 'vue';
import type { UserModelFieldError } from '@shared/user-models';
import { renderText } from '@/composables/useLocalizedText';

// Core's field paths the form shows beside a control (EndpointField `path`); an error on any other path, or on none, shows in the footer.
const PLACED_PATH = /^(id|name|preset|baseUrl|api|apiKey|headers\.\d+\.(name|value)|models|models\.\d+\.(id|name|contextWindow|maxTokens|cost\.(input|output|cacheRead|cacheWrite)|samplingParams\.(temperature|top_p)|headers\.\d+\.(name|value)))$/;

/** The errors of the form's last refused save, by core's field path. */
export interface EndpointErrors {
  /** Bumped on each refused save, so a field in error replays its shake. */
  readonly seq: Ref<number>;
  message(path: string): string | undefined;
  readonly unplaced: ComputedRef<string[]>;
  /** The path whose field takes focus as it mounts: one inside a model row the refusal just opened. */
  readonly focusRequest: Ref<string | null>;
}

const KEY: InjectionKey<EndpointErrors> = Symbol('endpointErrors');

export function isPlacedPath(path: string): boolean {
  return PLACED_PATH.test(path);
}

/** `orphans`: placed paths whose field the form does not render, which the footer lists with the unplaced ones. */
export function provideEndpointErrors(errors: Ref<readonly UserModelFieldError[]>, orphans: Ref<ReadonlySet<string>>): EndpointErrors {
  const byPath = computed(() => {
    const map = new Map<string, string>();
    for (const error of errors.value) if (error.field !== undefined && !map.has(error.field)) map.set(error.field, renderText(error.message));
    return map;
  });
  const value: EndpointErrors = {
    seq: ref(0),
    message: (path) => byPath.value.get(path),
    unplaced: computed(() => errors.value
      .filter((error) => error.field === undefined || !isPlacedPath(error.field) || orphans.value.has(error.field))
      .map((error) => renderText(error.message))),
    focusRequest: ref(null),
  };
  provide(KEY, value);
  return value;
}

export function useEndpointErrors(): EndpointErrors {
  const errors = inject(KEY, null);
  if (!errors) throw new Error('An endpoint field rendered outside the endpoint form');
  return errors;
}
