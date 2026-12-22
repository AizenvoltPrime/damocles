import { onMounted, toValue, watch, type MaybeRefOrGetter } from 'vue';
import { useEventListener } from '@vueuse/core';
import { injectListboxRootContext } from 'reka-ui';
import { isEditableTarget } from '@/utils/editable-target';
import { hasOpenOverlay } from '@/composables/useOverlayEscape';

/** On the root of the prompt card docked above the composer, of which the page shows one: the composer's Escape skips it. */
export const DOCK_PROMPT_SELECTOR = '[data-dock-prompt]';
/** On the bar that moves between the waiting prompts: a card it brings up leaves focus on it. */
export const PROMPT_QUEUE_SELECTOR = '[data-prompt-queue]';

// A digit inside another widget (an open menu, popover or listbox) is that widget's typeahead.
const OTHER_WIDGET = '[data-dismissable-layer], [role="menu"], [role="listbox"], [role="dialog"]';

/**
 * Digits 1-9 answer the shown dock prompt, `card`, from anywhere but a text field and another widget; `answer` returns false
 * when the digit picks nothing. The listener is past the card's hold, so `refuse` (the card's gate) is asked first.
 */
export function useDockPromptDigits(card: MaybeRefOrGetter<HTMLElement | null | undefined>, answer: (digit: number) => boolean, refuse: () => boolean): void {
  useEventListener(document, 'keydown', (e: KeyboardEvent) => {
    const element = toValue(card);
    if (!element || e.defaultPrevented || e.repeat || !/^[1-9]$/.test(e.key)) return;
    if (e.ctrlKey || e.metaKey || e.altKey || isEditableTarget(e.target) || hasOpenOverlay()) return;
    if (e.target instanceof Element && !element.contains(e.target) && e.target.closest(OTHER_WIDGET)) return;
    if (refuse()) return;
    if (answer(Number(e.key))) e.preventDefault();
  });
}

/** Whether a prompt card that just showed may take focus: never from a text field, another card, the bar or an overlay. */
export function mayTakeFocus(card: Element | null | undefined): boolean {
  const active = document.activeElement;
  const owner = active?.closest(`${DOCK_PROMPT_SELECTOR}, ${PROMPT_QUEUE_SELECTOR}`);
  return !isEditableTarget(active) && (!owner || owner === card) && !hasOpenOverlay();
}

// Dispatched on a dock prompt's options list by `focusDockPrompt`.
const FOCUS_OPTIONS_EVENT = 'damocles:focus-dock-options';
// A reka radiogroup root is a tab stop that passes focus to its checked radio, else its first, even before any radio has had focus.
const FORM_FIELD = 'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [role="checkbox"], [role="radiogroup"][tabindex="0"], [role="radio"][tabindex="0"]';
const FOCUSABLE = 'button:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Focus a dock prompt for a user action that names it (a notification's Review), whatever holds focus: the control
 * it marks `data-dock-focus`, else its options list, else its first form field, else its first control. The mount-time
 * hold in `useDockPromptOptionsFocus` does not apply.
 */
export function focusDockPrompt(card: HTMLElement): void {
  const marked = card.querySelector<HTMLElement>('[data-dock-focus]');
  if (marked) {
    marked.focus();
    return;
  }
  const options = card.querySelector<HTMLElement>('[role="listbox"]');
  // A listbox that is not a `DockPromptOptions` leaves the event unanswered, and the card's fields take focus.
  const answered = options ? !options.dispatchEvent(new CustomEvent(FOCUS_OPTIONS_EVENT, { cancelable: true })) : false;
  if (!answered) (card.querySelector<HTMLElement>(FORM_FIELD) ?? card.querySelector<HTMLElement>(FOCUSABLE))?.focus();
}

/** Answers `focusDockPrompt` on the options list: releases the hold and focuses the highlighted option, or the first. */
export function useDockPromptOptionsExplicitFocus(list: MaybeRefOrGetter<HTMLElement | null | undefined>): void {
  const root = injectListboxRootContext();
  useEventListener(() => toValue(list), FOCUS_OPTIONS_EVENT, (event: Event) => {
    event.preventDefault();
    root.focusable.value = true;
    const highlighted = root.highlightedElement.value;
    if (highlighted?.isConnected) root.changeHighlight(highlighted);
    else root.highlightFirstItem();
  });
}

/**
 * A dock prompt's options take focus as they mount where `mayTakeFocus` allows it. Called inside reka's `ListboxRoot`,
 * which focuses its first highlighted item one tick after mount.
 */
export function useDockPromptOptionsFocus(list: MaybeRefOrGetter<HTMLElement | null | undefined>): void {
  const root = injectListboxRootContext();
  onMounted(() => {
    if (mayTakeFocus(toValue(list)?.closest(DOCK_PROMPT_SELECTOR))) return;
    root.focusable.value = false;
    watch(root.highlightedElement, () => { root.focusable.value = true; }, { once: true });
  });
}
