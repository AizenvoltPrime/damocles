import { isolated } from '@shared/bidi-isolate';
import { causeToFix, reasonInSentence } from '../../shared/repair-commands';

type Translate = (key: string, values?: Record<string, unknown>) => string;
type Params = Readonly<Record<string, string | number>>;

/**
 * Why a stage could not do its work in a ~/.damocles, for the middle of a sentence: a cause of its own (core's FolderCause) in
 * words, its path marked for PathText, or the operating system's own text.
 */
export function folderReason({ reason, cause }: Params, t: Translate): string {
  if (cause === undefined) return reasonInSentence(reason, t('local.private.reason.unknown'));
  const named = reasonInSentence(reason, '?');
  return t(`remote.repair.cause.${cause}`, { reason: cause === 'leadsToHome' ? isolated(named) : named });
}

/** What the user does about a cause that no change of the folder's permissions lifts; undefined for any other. */
export function folderFix({ cause }: Params, t: Translate): string | undefined {
  const known = causeToFix(cause);
  return known && t(`remote.repair.fix.${known}`);
}
