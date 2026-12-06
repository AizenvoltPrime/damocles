// Beyond this many live views of one kind in a window, the least recently shown other one is destroyed and rebuilt when
// its tab shows again (D79).
export const MAX_LIVE_PAGE_VIEWS = 4;

/** The tabs whose views go so that at most MAX_LIVE_PAGE_VIEWS of `live` stay, `shown` among them; least recently shown first. */
export function evictedViews<T extends { readonly lastShown: number }>(live: readonly T[], shown: T): T[] {
  const others = live.filter((tab) => tab !== shown).sort((a, b) => a.lastShown - b.lastShown);
  return others.slice(0, Math.max(0, live.length - MAX_LIVE_PAGE_VIEWS));
}
