import type { ChatSetup } from '../core-protocol';
import type { SavedSetups } from './saved-setups';

export interface RestoredShow {
  // the saved setup the restore re-applies
  readonly setup: ChatSetup | undefined;
  readonly restore: Promise<void>;
  readonly show: () => void;
  // no later selection overtook this one
  readonly current: () => boolean;
  readonly report: (err: unknown) => void;
}

/**
 * Shows a restored new chat (a launch, an unpark): at once, except one whose worktree choice comes back, which shows only once its
 * restore settled, as a New menu worktree chat does, so no send reaches the project folder before core holds the choice.
 */
export async function showRestored({ setup, restore, show, current, report }: RestoredShow): Promise<void> {
  const shown = (): void => {
    try {
      show();
    } catch (err) {
      report(err);
    }
  };
  if (setup?.worktreeOptIn === undefined) {
    shown();
    await restore.catch(report);
    return;
  }
  await restore.catch(report);
  if (current()) shown();
}

export interface HeldRestoreDeps<V> {
  // the chats retention leaves alone
  readonly held: { add(view: V): unknown; delete(view: V): unknown };
  readonly setups: Pick<SavedSetups, 'settled'>;
}

/**
 * A restored chat's restore, its saved setup's included (a launch, an unpark, a kept remote chat): retention leaves the chat alone
 * from before core restores it until that settled, as it does a New menu worktree chat, and a restore that throws settles its
 * saved setup as never taken back.
 */
export async function restoreHeld<V extends { readonly panelId: string }>(deps: HeldRestoreDeps<V>, view: V, restore: () => Promise<void>): Promise<void> {
  deps.held.add(view);
  try {
    await restore();
  } catch (err) {
    deps.setups.settled(view.panelId, false);
    throw err;
  } finally {
    deps.held.delete(view);
  }
}
