const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A version's age as the history popover's compact one: "now", "3 min", "2 hr", then the weekday within a week, then the date. */
export function versionAge(createdAt: number, now: number, locale: string): string {
  const elapsed = Math.max(0, now - createdAt);
  if (elapsed < MINUTE) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' }).format(0, 'second');
  if (elapsed < HOUR) return new Intl.NumberFormat(locale, { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(Math.floor(elapsed / MINUTE));
  if (elapsed < DAY) return new Intl.NumberFormat(locale, { style: 'unit', unit: 'hour', unitDisplay: 'short' }).format(Math.floor(elapsed / HOUR));
  if (elapsed < 7 * DAY) return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(createdAt);
  const sameYear = new Date(createdAt).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, sameYear ? { month: 'short', day: 'numeric' } : { dateStyle: 'medium' }).format(createdAt);
}
