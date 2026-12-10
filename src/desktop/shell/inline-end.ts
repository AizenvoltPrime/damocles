/** The physical side of `element`'s inline end, as a popup's `side`: right, or left where its direction is right to left. */
export const inlineEndSide = (element: Element): 'left' | 'right' => (getComputedStyle(element).direction === 'rtl' ? 'left' : 'right');
