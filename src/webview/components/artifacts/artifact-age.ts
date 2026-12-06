const MINUTE = 60_000;
const DAY = 86_400_000;
const UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [['week', 7 * DAY], ['day', DAY], ['hour', 60 * MINUTE], ['minute', MINUTE]];

/** How long ago an artifact changed, "3 minutes ago", "yesterday"; past four weeks the locale's date. */
export function artifactAge(updatedAt: number, locale: string, now: number = Date.now()): string {
  const elapsed = Math.max(0, now - updatedAt);
  if (elapsed >= 28 * DAY) return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(updatedAt);
  const [unit, size] = UNITS.find(([, ms]) => elapsed >= ms) ?? ['minute', MINUTE];
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-Math.floor(elapsed / size), unit);
}
