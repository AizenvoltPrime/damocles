export interface Slide {
  readonly element: HTMLElement;
  // its client rect before the DOM moved it
  readonly from: DOMRectReadOnly;
  // the transition it slides with, removed once it is in place
  readonly classes: readonly string[];
}

/** Slides each element from where it stood to where it stands now; one that moved less than a px stays. */
export function slideFrom(slides: Iterable<Slide>): void {
  const moved = [...slides].flatMap((slide) => {
    const to = slide.element.getBoundingClientRect();
    const dx = slide.from.left - to.left;
    const dy = slide.from.top - to.top;
    return Math.abs(dx) < 1 && Math.abs(dy) < 1 ? [] : [{ ...slide, dx, dy }];
  });
  if (moved.length === 0) return;
  // every rect is read and every offset written before the one reflow that places them all where they stood
  for (const { element, dx, dy } of moved) element.style.transform = `translate(${dx}px, ${dy}px)`;
  void moved[0]!.element.offsetWidth;
  for (const { element, classes } of moved) {
    element.classList.add(...classes);
    element.style.transform = '';
    element.addEventListener('transitionend', () => element.classList.remove(...classes), { once: true });
  }
}
