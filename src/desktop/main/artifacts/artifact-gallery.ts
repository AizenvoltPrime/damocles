// A project's gallery tab (docs/artifacts.md "The gallery"): main names a loaded chat of the project and an artifact id, and that
// chat's core lists, reads and deletes; a remote core's text reaches the shell as visible text.
import { MAX_ARTIFACT_TITLE_CHARS, type ArtifactList } from '../../../shared/types/artifacts';
import { boundedVisible } from '../../../shared/visible-text';

export interface GalleryChatFacts<C> {
  // the project a loaded chat belongs to; undefined while it has none
  readonly projectOf: (chat: C) => string | undefined;
  // when the chat was last shown, larger is later; 0 when never
  readonly lastViewed: (chat: C) => number;
}

/**
 * The chat a gallery tab of `projectKey` asks: the selected chat when it is of that project, else the loaded chat of that project
 * shown last; undefined when none is loaded.
 */
export function galleryHostChat<C>(projectKey: string, selected: C | undefined, loaded: readonly C[], facts: GalleryChatFacts<C>): C | undefined {
  if (selected !== undefined && facts.projectOf(selected) === projectKey) return selected;
  let best: C | undefined;
  for (const chat of loaded) {
    if (facts.projectOf(chat) !== projectKey) continue;
    if (best === undefined || facts.lastViewed(chat) > facts.lastViewed(best)) best = chat;
  }
  return best;
}

const shown = (text: string): string => boundedVisible(text.replace(/\s+/g, ' ').trim(), MAX_ARTIFACT_TITLE_CHARS);

/** A core's listing as the shell shows it: every title and name as visible text on one line. */
export function shownArtifactList(list: ArtifactList): ArtifactList {
  return {
    ...list,
    projectName: shown(list.projectName),
    rows: list.rows.map((row) => ({ ...row, title: shown(row.title), ...(row.chatTitle !== undefined ? { chatTitle: shown(row.chatTitle) } : {}) })),
  };
}
