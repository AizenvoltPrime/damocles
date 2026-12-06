// What no bundle carries in any folder of it: an import writes through core, where no gate judges a project-level control
// file or a git folder (docs/permissions.md "Control files").
import type { LocalizedText } from '../../shared/localized-text';
import { bundleSegmentKey, controlNameIn } from '../control-files';
import { l } from '../l10n';

/**
 * Whether a bundle's folder-relative file path is or lies below a project-level control file (`controlNameIn`) or a `.git` folder,
 * read alike on every host, since a bundle travels between them.
 */
export function isUncarried(relPath: string): boolean {
  return relPath.split('/').some((segment) => bundleSegmentKey(segment) === '.git') || controlNameIn(relPath) !== undefined;
}

/** Why a bundle holding such a file, shown as `shown`, is refused. */
export function uncarriedRefusal(shown: LocalizedText): LocalizedText {
  return l('This bundle holds {0}, a settings, hooks, MCP, pi or git file, which a bundle never carries.', shown);
}
