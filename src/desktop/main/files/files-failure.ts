import { LocalizedError, type LocalizedText } from '../../../shared/localized-text';
import { tailOfShown, visibleText } from '../../../shared/visible-text';
import { MAX_OVERLAY_LABEL_LENGTH } from '../../preload/overlay-channels';
import type { EditorOpenResult, FilesDeleteResult, FilesListResult, FilesMutationResult } from '../../preload/shell-channels';
import type { ConfineRefusal } from '../../local-services/confine';
import type { MessageQuestion } from '../message-dialog';
import { fittingLines } from '../message-preview';

export type FilesAction = 'create' | 'rename' | 'delete' | 'reveal' | 'list' | 'open';

// A user's open keeps its confinement's refusal (share: a link to a network share or WSL path; oldDaemon: a link out of the
// project on a daemon without files.links).
export type FilesOpenResult = EditorOpenResult | ConfineRefusal;

type FilesResult = FilesMutationResult | FilesDeleteResult | FilesListResult | FilesOpenResult;

export type FilesFailure = Exclude<FilesResult, { readonly ok: true }>;

type Translate = (message: string, ...args: string[]) => string;

export type FilesFailed = { readonly ok: false; readonly reason: 'failed'; readonly message: string };

/**
 * A Files action that throws resolves as one that failed, so its failure is reported the same way: a LocalizedError in the
 * user's language (render), any other error as written.
 */
export async function settleFilesAction<T extends FilesResult>(run: () => Promise<T>, log: (line: string) => void, render: (text: LocalizedText) => string): Promise<T | FilesFailed> {
  try {
    return await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[files] ${message}`);
    return { ok: false, reason: 'failed', message: err instanceof LocalizedError ? render(err.text) : message };
  }
}

/**
 * Why a Files action failed, as a sentence of its own. hostName: the remote host holding the entry, asked only for a refusal
 * of its daemon; render: a failure's own words (error) in the user's language; rawNewName: a create or rename's typed name.
 */
export function filesFailureReason(t: Translate, render: (text: LocalizedText) => string, hostName: () => string, result: FilesFailure, rawNewName = ''): string {
  const newName = visibleText(rawNewName);
  const refusal = 'refusal' in result ? result.refusal : undefined;
  const error = 'error' in result ? result.error : undefined;
  return result.reason === 'exists' ? t('A file or folder named {0} already exists there.', newName)
    : result.reason === 'invalidName' ? t('{0} is not a valid file or folder name.', newName)
      : result.reason === 'sessionFile' ? t('Chat files are kept there, and only Damocles changes them.')
        : refusal === 'share' ? t('A link on its path leads to a network share or WSL path.')
          : refusal === 'oldDaemon' ? t('Update the Damocles server on {0} to open links that lead outside the project.', visibleText(hostName()))
            : result.reason === 'outside' ? t('That location is outside the project.')
              : result.reason === 'missing' ? t('It is no longer there.')
                : error !== undefined ? visibleText(render(error))
                  : ('message' in result ? visibleText(result.message) : undefined) ?? t('The file system refused it.');
}

/**
 * The one error toast a failed Files action shows, naming the entry and the reason, as VS Code's explorer shows an error
 * notification; undefined for a success and for a cancel, which the user chose.
 */
export function filesFailureMessage(t: Translate, render: (text: LocalizedText) => string, action: FilesAction, rawName: string, hostName: () => string, result: FilesResult, rawNewName: string = rawName): string | undefined {
  if (result.ok || result.reason === 'cancelled') return undefined;
  const name = visibleText(rawName);
  const reason = filesFailureReason(t, render, hostName, result, rawNewName);
  switch (action) {
    case 'create': return t('Damocles could not create {0}: {1}', name, reason);
    case 'rename': return t('Damocles could not rename {0}: {1}', name, reason);
    case 'delete': return t('Damocles could not delete {0}: {1}', name, reason);
    case 'reveal': return t('Damocles could not reveal {0}: {1}', name, reason);
    case 'list': return t('Damocles could not open the folder {0}: {1}', name, reason);
    case 'open': return t('Damocles could not open {0}: {1}', name, reason);
  }
}

/** The one error toast of a failed Copy Path or Copy Relative Path: the entry's name, or how many when there are several. */
export function copyPathsFailureMessage(t: Translate, render: (text: LocalizedText) => string, relativePaths: readonly string[], hostName: () => string, result: FilesFailure): string {
  const reason = filesFailureReason(t, render, hostName, result);
  const only = relativePaths.length === 1 ? relativePaths[0]! : undefined;
  return only === undefined
    ? t('Damocles could not copy the paths of {0} items: {1}', String(relativePaths.length), reason)
    : t('Damocles could not copy the path of {0}: {1}', visibleText(only.slice(only.lastIndexOf('/') + 1)), reason);
}

// characters of a path a "path: reason" line keeps however long its reason is
const MIN_PATH_CHARS = 60;

/**
 * An entry's shown path and why it stayed, as one "path: reason" line. A long path loses its start, never the file name at its
 * end, and more of it when the line has a bound (max); the reason is always whole.
 */
export function reasonLine(shownPath: string, reason: string, max: number = Infinity): string {
  const room = Math.max(MIN_PATH_CHARS, Math.min(MAX_OVERLAY_LABEL_LENGTH, max - reason.length - 2));
  return `${shownPath.length > room ? `…${tailOfShown(shownPath, room - 1)}` : shownPath}: ${reason}`;
}

// total: the entries asked for; trashed, removed: those moved to the trash and deleted permanently; lines: reasonLine of each other one
export interface DeleteTally {
  readonly total: number;
  readonly trashed: number;
  readonly removed: number;
  readonly lines: readonly string[];
}

export interface DeleteSummary {
  readonly severity: 'warning' | 'error';
  readonly message: string;
  // the toast's one action, which opens details
  readonly action: string;
  readonly details: MessageQuestion;
}

/** The one notice a delete of several entries closes with when some stayed (docs/invariants.md "Files failures"). */
export function deleteSummary(t: Translate, tally: DeleteTally): DeleteSummary {
  const { total, trashed, removed, lines } = tally;
  const message = t('Damocles could not delete {0} of {1} items.', String(lines.length), String(total));
  const detail = trashed + removed === 0 ? t('Nothing was deleted.')
    : removed === 0 ? (trashed === 1 ? t('The other item is in the trash.') : t('The other {0} are in the trash.', String(trashed)))
      : trashed === 0 ? (removed === 1 ? t('The other item was deleted permanently.') : t('The other {0} were deleted permanently.', String(removed)))
        : t('The other {0} were deleted: {1} moved to the trash, {2} deleted permanently.', String(trashed + removed), String(trashed), String(removed));
  return {
    severity: trashed + removed === 0 ? 'error' : 'warning',
    message,
    action: t('Show details'),
    details: { severity: 'info', message, detail, preview: fittingLines(lines, t), wrapPreview: true, actions: [t('OK')], defaultAction: 0 },
  };
}
