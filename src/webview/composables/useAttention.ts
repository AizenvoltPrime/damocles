import { nextTick, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { focusDockPrompt } from '@/composables/useDockPrompt';
import { revealDockItem } from '@/composables/useKeepWholeInView';

// A card drawn later than this, such as an async card slow to load, takes no focus: the user has moved on by then.
const ATTENTION_WAIT_MS = 2000;

// The card of the prompt the dock shows, while it is in the page.
let card: HTMLElement | null = null;
let waiting: { readonly shows: () => boolean; readonly until: number } | null = null;

/** Plays the attention ring (`d-attention` in motion.css) on `element` from its start. */
export function playAttention(element: HTMLElement): void {
  element.classList.remove('d-attention');
  // Reading layout here makes the browser drop the old animation, so the class added next starts it over.
  void element.offsetWidth;
  element.classList.add('d-attention');
  const done = (event: AnimationEvent): void => {
    if (event.animationName !== 'd-attention-ring') return;
    element.classList.remove('d-attention');
    element.removeEventListener('animationend', done);
  };
  element.addEventListener('animationend', done);
}

function attend(): void {
  if (!waiting || !card?.isConnected) return;
  const { shows, until } = waiting;
  waiting = null;
  if (!shows() || performance.now() > until) return;
  // before the focus, which would scroll only the focused control into view
  revealDockItem(card);
  focusDockPrompt(card);
  playAttention(card);
}

/** Registers a prompt's card for `requestAttention` while it is shown; a request made before it was drawn reaches it. */
export function useAttentionCard(element: MaybeRefOrGetter<HTMLElement | null | undefined>): void {
  watch(() => toValue(element) ?? null, (shown, _previous, onCleanup) => {
    if (!shown) return;
    card = shown;
    onCleanup(() => {
      if (card === shown) card = null;
    });
    // a tick later the card's own focus as it mounts is over
    if (waiting) void nextTick(attend);
  }, { immediate: true, flush: 'post' });
}

/**
 * The user chose a notification's action for the prompt the dock now shows: brings its card whole into view, focuses it and
 * plays its ring, once it is drawn. `shows` says whether the dock still shows that prompt.
 */
export function requestAttention(shows: () => boolean): void {
  waiting = { shows, until: performance.now() + ATTENTION_WAIT_MS };
  void nextTick(attend);
}
