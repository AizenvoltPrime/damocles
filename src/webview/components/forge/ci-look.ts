import type { Component } from 'vue';
import { CircleCheck, CircleDashed, CircleMinus, CirclePause, CircleSlash, CircleX, Clock, Hand, LoaderCircle } from 'lucide-vue-next';
import type { CiState } from '@shared/forge/ci';
import type { CiColor, CiLogLevel, CiLogSpan } from '@shared/forge/ci-log';

type Translate = (key: string, values?: Record<string, unknown>) => string;

/** A CI state's icon and tone: every state has its own shape, so colour is never the only signal. */
export interface CiLook {
  readonly icon: Component;
  readonly tone: string;
  readonly spin: boolean;
}

const LOOKS: Readonly<Record<CiState, CiLook>> = {
  running: { icon: LoaderCircle, tone: 'text-(--d-accent-text)', spin: true },
  passed: { icon: CircleCheck, tone: 'text-(--d-success-text)', spin: false },
  failed: { icon: CircleX, tone: 'text-(--d-danger-text)', spin: false },
  canceled: { icon: CircleSlash, tone: 'text-(--d-faint-text)', spin: false },
  skipped: { icon: CircleMinus, tone: 'text-(--d-faint-text)', spin: false },
  created: { icon: CirclePause, tone: 'text-(--d-faint-text)', spin: false },
  pending: { icon: CircleDashed, tone: 'text-(--d-faint-text)', spin: false },
  scheduled: { icon: Clock, tone: 'text-(--d-faint-text)', spin: false },
  manual: { icon: Hand, tone: 'text-(--d-faint-text)', spin: false },
};

export const ciLook = (state: CiState): CiLook => LOOKS[state];

/** The state in words ("running", "passed"), as the accessible names and the announcements say it. */
export const ciStateWord = (state: CiState, t: (key: string) => string): string => t(`forge.ci.state.${state}`);

/** A job's or pipeline's duration as the design writes it: 38s, 2m 05s, 1h 04m. */
export function ciDuration(seconds: number, t: Translate): string {
  const whole = Math.max(0, Math.round(seconds));
  const pad = (value: number): string => String(value).padStart(2, '0');
  if (whole < 60) return t('forge.ci.duration.seconds', { s: whole });
  if (whole < 3600) return t('forge.ci.duration.minutes', { m: Math.floor(whole / 60), s: pad(whole % 60) });
  return t('forge.ci.duration.hours', { h: Math.floor(whole / 3600), m: pad(Math.floor((whole % 3600) / 60)) });
}

/** A log line's tone by its level; the level word beside it keeps colour from being the only signal. */
export const LEVEL_TONE: Readonly<Record<CiLogLevel, string>> = { error: 'text-(--d-danger-text)', warning: 'text-(--d-warning-text)', notice: 'text-(--d-info-text)' };

/** A colour as CSS: the 16 terminal colours from the theme's --d-ansi-* tokens; the parser sends 16-255 and truecolor as rgb. */
export function ciColor(color: CiColor): string {
  return 'rgb' in color ? `rgb(${color.rgb[0]} ${color.rgb[1]} ${color.rgb[2]})` : `var(--d-ansi-${color.palette})`;
}

export function spanStyle(span: CiLogSpan): Record<string, string> | undefined {
  const fg = span.fg && ciColor(span.fg);
  const bg = span.bg && ciColor(span.bg);
  if (span.inverse) return { color: bg ?? 'var(--d-bg)', backgroundColor: fg ?? 'var(--d-text)' };
  if (!fg && !bg) return undefined;
  return { ...(fg ? { color: fg } : {}), ...(bg ? { backgroundColor: bg } : {}) };
}

export function spanClass(span: CiLogSpan): string {
  return [span.bold ? 'font-semibold' : '', span.dim ? 'opacity-60' : '', span.italic ? 'italic' : '', span.underline ? 'underline' : ''].filter(Boolean).join(' ');
}
