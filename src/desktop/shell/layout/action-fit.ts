/**
 * VS Code's action bar with overflow: how many of the actions, `widths` in priority order, show in `room` px, the rest folding
 * from the end under a More button `more` px wide; neighbours are `gap` px apart. `more` is false while every action fits,
 * unless `moreAlways`, and `shown: 0, more: false` means not even More fits.
 */
export function fitActions(
  widths: readonly number[],
  { room, gap, more, moreAlways = false }: { readonly room: number; readonly gap: number; readonly more: number; readonly moreAlways?: boolean },
): { readonly shown: number; readonly more: boolean } {
  // half a pixel of slack for a subpixel room
  const free = room + 0.5;
  const span = (count: number): number => widths.slice(0, count).reduce((sum, width) => sum + width + gap, 0);
  if (!moreAlways && span(widths.length) - gap <= free) return { shown: widths.length, more: false };
  for (let shown = widths.length; shown >= 0; shown--) {
    if (span(shown) + more <= free) return { shown, more: true };
  }
  return { shown: 0, more: false };
}
