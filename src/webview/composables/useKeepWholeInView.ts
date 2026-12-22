import { toValue, watch, type MaybeRefOrGetter } from 'vue';
import { DOCK_PROMPT_SELECTOR } from './useDockPrompt';

// Only the page that scrolls moves, never the document or a frame around it.
const REVEAL: ScrollIntoViewOptions = { block: 'nearest', container: 'nearest' };
const SCROLLS: ReadonlySet<string> = new Set(['auto', 'scroll', 'hidden']);
// CSS px a position or a height may differ by from rounding alone: offsetTop is a whole number, a box's height is not.
const ROUNDING = 1;

/** The scroll container `container: 'nearest'` scrolls. */
function scrollerOf(element: HTMLElement): HTMLElement {
  for (let box = element.parentElement; box; box = box.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(box);
    if (SCROLLS.has(overflowY) || SCROLLS.has(overflowX)) return box;
  }
  return document.documentElement;
}

// offsetTop ignores transforms, an entering card's slide among them, and the scroll of every scroller around the element.
function layoutTop(element: HTMLElement): number {
  let top = 0;
  for (let box: Element | null = element; box instanceof HTMLElement; box = box.offsetParent) top += box.offsetTop;
  return top;
}

interface DockItem {
  readonly element: HTMLElement;
  readonly restartHold: () => void;
  readonly readScroll: () => void;
  /** Whether any of it was in view where it was last seen. */
  readonly inView: () => boolean;
}
// Every gated item the dock shows: a prompt card and the screenshot grant strip can be there together.
const items = new Set<DockItem>();

/** Scrolls a dock item whole into view, and restarts the hold of every dock item the scroll moved under the pointer. */
export function revealDockItem(element: HTMLElement): void {
  const before = new Map([...items].map((item) => [item, item.element.getBoundingClientRect().top]));
  const prompt = [...items].find((item) => item.element !== element && item.element.matches(DOCK_PROMPT_SELECTOR) && item.inView());
  element.scrollIntoView(REVEAL);
  // last, so on a page too short for both the grant strip gives way
  prompt?.element.scrollIntoView(REVEAL);
  for (const [item, top] of before) {
    if (item.element.getBoundingClientRect().top !== top) item.restartHold();
    item.readScroll();
  }
}

/**
 * Reveals a gated dock item when it is shown, and again when a change of layout moves or resizes it while part of it was in
 * view; a scroll alone reveals nothing. Sees every move only while the page holds its rows in a box that grows with them
 * (App.vue's `chat-page-content`). See docs/invariants.md "Theme CSS and trusted regions".
 */
export function useKeepWholeInView(target: MaybeRefOrGetter<HTMLElement | null | undefined>, restartHold: () => void): void {
  watch(() => toValue(target) ?? null, (element, _previous, onCleanup) => {
    if (!element) return;
    const page = scrollerOf(element);
    const inPage = (): number => layoutTop(element) - layoutTop(page);
    // where the item was last seen: its place in the page and its height, at the scroll the user or a reveal last left
    let offset = inPage();
    let height = element.getBoundingClientRect().height;
    let scrolled = page.scrollTop;
    const readScroll = (): void => {
      scrolled = page.scrollTop;
    };
    const inView = (): boolean => offset - scrolled + height > 0 && offset - scrolled < page.clientHeight;
    const item: DockItem = { element, restartHold, readScroll, inView };
    items.add(item);
    revealDockItem(element);
    const observer = new ResizeObserver(() => {
      const nowHeight = element.getBoundingClientRect().height;
      const moved = Math.abs(inPage() - page.scrollTop - (offset - scrolled)) > ROUNDING;
      if (!moved && Math.abs(nowHeight - height) <= ROUNDING) return;
      const wasInView = inView();
      offset = inPage();
      height = nowHeight;
      readScroll();
      if (moved) restartHold();
      if (wasInView) revealDockItem(element);
    });
    for (let box: HTMLElement | null = element; box; box = box === page ? null : box.parentElement) observer.observe(box, { box: 'border-box' });
    page.addEventListener('scroll', readScroll, { passive: true });
    onCleanup(() => {
      items.delete(item);
      observer.disconnect();
      page.removeEventListener('scroll', readScroll);
    });
  }, { flush: 'post', immediate: true });
}
