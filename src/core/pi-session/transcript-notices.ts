import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { LocalizedText } from '../../shared/localized-text';
import { usageOfEntry, type AccountingEntry } from '../../shared/usage-accounting';
import { l, verbatim } from '../l10n';

type UsageEntry = Extract<SessionEntry, { type: 'usage' }>;

/** The `usage` entry kind pi's cache warmer appends for each warming request. */
export const CACHE_WARM_USAGE = 'cache_warm';

/** The one note pi's cache warmer writes (`cache-warmer.js`); any other note is an extension's own words. */
const EXTENSION_OVERRIDE_NOTE = 'extension override';

type CompactionBilling = { billedTokens: number; billedCost: number } | Record<never, never>;

/** What a compaction's summarizing call billed, for its boundary card only; nothing when pi recorded no usage. */
export function compactionBilling(entry: AccountingEntry): CompactionBilling {
  const usage = usageOfEntry(entry);
  return usage ? { billedTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, billedCost: usage.cost.total } : {};
}

function warmingNote(note: unknown): LocalizedText | undefined {
  if (typeof note !== 'string' || note === '') return undefined;
  return note === EXTENSION_OVERRIDE_NOTE ? l('extension override') : verbatim(note);
}

/**
 * The transcript notice for one cache-warming `usage` entry, timed by the entry so a replay places it where it showed live,
 * or now when the entry's time does not parse; nothing when the entry carries no usage.
 */
export function cacheWarmingNoticeOf(entry: UsageEntry): Extract<ExtensionToWebviewMessage, { type: 'cacheWarmingNotice' }> | undefined {
  const usage = usageOfEntry(entry);
  if (!usage) return undefined;
  const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
  const note = warmingNote(entry.note);
  return { type: 'cacheWarmingNotice', cost: usage.cost.total, ...(note ? { note } : {}), timestamp: Number.isFinite(at) ? at : Date.now() };
}
