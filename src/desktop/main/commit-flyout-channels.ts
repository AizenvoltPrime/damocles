import { COMMIT_FLYOUT_ACTIONS, OVERLAY_CHANNELS, type CommitFlyoutAction, type CommitFlyoutAnchor, type CommitFlyoutLeft, type CommitFlyoutTarget, type OverlayRect, type OverlayRequest } from '../preload/overlay-channels';
import { scanReferences, type ForgeReference } from '../../shared/forge/references';
import type { CiTarget } from '../../shared/forge/ci';
import { insideViewport, parseRect, RECT_SLACK } from './overlay';
import { parseForgeReference } from './forge/forge-host';

type CommitFlyoutCard = Extract<OverlayRequest, { kind: 'commitFlyout' }>;

export interface CommitFlyoutOverlay {
  handleWhileOpen<T>(channel: string, isOpen: (...args: unknown[]) => boolean, handler: (...args: unknown[]) => T | Promise<T>): void;
  isOpen(kind: 'commitFlyout'): boolean;
  openCommitFlyout(): CommitFlyoutCard | undefined;
  placeCommitFlyout(rect: OverlayRect): void;
  // false: the card did not hold focus, so nothing moved
  leaveCommitFlyout(): boolean;
}

// The Graph commit menu's and the commit details' own actions, which the card runs on the commit main checked it shows.
export interface CommitFlyoutActions {
  // ScmHost.run: Open Changes, a file's diff at the commit and Add Commit to Chat, each validated as the shell's are
  run(request: unknown): Promise<unknown>;
  // ScmHost.copy: Copy Commit ID and Copy Commit Message
  copy(request: unknown): Promise<void>;
  // ForgeHost.openOnServer; the server's name, or null
  openOnServer(repoId: string, target: CiTarget): Promise<string | null>;
  // an issue or MR/PR on the repository's server through the link command, whose toast says what happened
  openReference(repoId: string, reference: ForgeReference): Promise<void>;
  // the shell reads the commit's CI again and updates the card
  retryStatus(target: CommitFlyoutTarget): void;
  // keyboard focus left the card for the shell page, which focuses the history row or asks for the Tab past the history
  left(left: CommitFlyoutLeft): void;
}

// The window's pages as focus routing tells them apart.
export interface FocusTargets<Contents> {
  // the shell page: the window's own contents
  readonly shell: Contents | undefined;
  // the overlay view, which holds the card
  readonly overlay: Contents | undefined;
  // a view of the window: a chat, an editor tab, the overlay
  readonly isWindowView: (contents: Contents) => boolean;
}

/**
 * Whether focus moving to `focused` closes the commit card: it stays only while focus is in the shell page or the card itself,
 * so another view of the window (a chat, an editor tab) closes it, and a page outside the window (a toast, devtools) does not.
 */
export function focusClosesCommitFlyout<Contents>(focused: Contents, targets: FocusTargets<Contents>): boolean {
  return focused !== targets.shell && focused !== targets.overlay && targets.isWindowView(focused);
}

/**
 * Whether a rect the page reports lies where placement.ts puts the card: inside its anchor's viewport, and over the sidebar
 * or beside it, so no wider than that frame.
 */
export function insideCardFrame(rect: OverlayRect, anchor: CommitFlyoutAnchor): boolean {
  const { sidebar, viewport } = anchor;
  const sidebarEnd = sidebar.x + sidebar.width;
  const over = rect.x >= sidebar.x - RECT_SLACK && rect.x + rect.width <= sidebarEnd + RECT_SLACK;
  const beside = rect.x >= sidebarEnd - RECT_SLACK;
  return insideViewport(rect, viewport) && (over || beside);
}

function malformed(channel: string): Error {
  return new Error(`Malformed ${channel} request from the overlay`);
}

// the call's own fields: the card's target and exactly the extra ones; undefined when malformed
function callFields(raw: unknown, extra: readonly string[]): (Record<string, unknown> & CommitFlyoutTarget) | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const call = raw as Record<string, unknown>;
  const keys = ['repoId', 'hash', ...extra];
  if (Object.keys(call).length !== keys.length || !keys.every((key) => Object.hasOwn(call, key))) return undefined;
  const { repoId, hash } = call;
  return typeof repoId === 'string' && typeof hash === 'string' ? { ...call, repoId, hash } : undefined;
}

function callOf(raw: unknown, extra: readonly string[], channel: string): Record<string, unknown> & CommitFlyoutTarget {
  const call = callFields(raw, extra);
  if (!call) throw malformed(channel);
  return call;
}

const sameReference = (a: ForgeReference, b: ForgeReference): boolean => a.sigil === b.sigil && a.number === b.number && a.path === b.path;

/**
 * The open commit card's channels on one window's overlay. Each answers closed unless a card is open and is the one the call
 * names, since key-repeat in the history replaces the card under the page's calls; a malformed call still throws. A file
 * must be one the card lists, a reference one its message links, and a rect one inside the card's frame.
 */
export function registerCommitFlyoutChannels(overlay: CommitFlyoutOverlay, actions: CommitFlyoutActions): void {
  // a malformed call is let through, so its handler refuses it
  const open = (extra: readonly string[]) => (raw: unknown): boolean => {
    const card = overlay.isOpen('commitFlyout') ? overlay.openCommitFlyout() : undefined;
    if (!card) return false;
    const call = callFields(raw, extra);
    return call === undefined || (call.repoId === card.repoId && call.hash === card.hash);
  };
  const shownCard = (raw: unknown, extra: readonly string[], channel: string): { readonly call: Record<string, unknown>; readonly card: CommitFlyoutCard } => {
    const call = callOf(raw, extra, channel);
    const card = overlay.openCommitFlyout();
    if (!card || card.repoId !== call.repoId || card.hash !== call.hash) throw new Error(`${channel} names a commit the card does not show`);
    return { call, card };
  };

  overlay.handleWhileOpen(OVERLAY_CHANNELS.commitFlyoutPlace, open(['rect']), (raw) => {
    const { call, card } = shownCard(raw, ['rect'], 'commitFlyout.place');
    const rect = parseRect(call['rect']);
    if (!rect) throw malformed('commitFlyout.place');
    if (!insideCardFrame(rect, card.anchor)) throw new Error('commitFlyout.place names a rect outside the card\'s frame');
    overlay.placeCommitFlyout(rect);
  });

  overlay.handleWhileOpen(OVERLAY_CHANNELS.commitFlyoutAction, open(['action']), async (raw) => {
    const { call, card } = shownCard(raw, ['action'], 'commitFlyout.action');
    const action = call['action'];
    if (!(COMMIT_FLYOUT_ACTIONS as readonly unknown[]).includes(action)) throw malformed('commitFlyout.action');
    const { repoId, hash } = card;
    switch (action as CommitFlyoutAction) {
      case 'openChanges': await actions.run({ op: 'openCommit', repoId, commit: hash }); return;
      case 'addToChat': await actions.run({ op: 'addCommitToChat', repoId, commit: hash }); return;
      case 'copyMessage': await actions.copy({ repoId, kind: 'commitMessage', value: hash }); return;
      case 'copyHash': await actions.copy({ repoId, kind: 'commitId', value: hash }); return;
      case 'openMerged': {
        const merged = card.view.merged;
        if (!merged) throw new Error('commitFlyout.openMerged names a card that shows no merge request');
        await actions.openReference(repoId, { sigil: merged.kind === 'pullRequest' ? '#' : '!', number: merged.number });
        return;
      }
      case 'retryStatus': actions.retryStatus({ repoId, hash }); return;
      case 'leaveBackward':
      case 'leaveForward': {
        const direction = action === 'leaveForward' ? 'forward' : 'backward';
        if (overlay.leaveCommitFlyout()) actions.left({ repoId, hash, direction });
        return;
      }
    }
  });

  overlay.handleWhileOpen(OVERLAY_CHANNELS.commitFlyoutOpenFile, open(['path']), async (raw) => {
    const { call, card } = shownCard(raw, ['path'], 'commitFlyout.openFile');
    const path = call['path'];
    const details = card.view.details;
    if (details.state !== 'ready' || !details.details.files.some((file) => file.path === path)) throw new Error('commitFlyout.openFile names a file the card does not list');
    await actions.run({ op: 'openCommit', repoId: card.repoId, commit: card.hash, path });
  });

  overlay.handleWhileOpen(OVERLAY_CHANNELS.commitFlyoutOpenReference, open(['reference']), async (raw) => {
    const { call, card } = shownCard(raw, ['reference'], 'commitFlyout.openReference');
    const reference = parseForgeReference(call['reference']);
    const { details, forgeKind } = card.view;
    const linked = details.state === 'ready' && forgeKind !== undefined
      && scanReferences(details.details.message, forgeKind, { cut: details.details.messageTruncated }).some((segment) => segment.reference !== undefined && sameReference(segment.reference, reference));
    if (!linked) throw new Error('commitFlyout.openReference names a reference the card\'s message does not link');
    await actions.openReference(card.repoId, reference);
  });

  overlay.handleWhileOpen(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, open([]), (raw) => {
    const { card } = shownCard(raw, [], 'commitFlyout.openPipeline');
    const status = card.view.status;
    if (status?.status !== 'ready') throw new Error('commitFlyout.openPipeline names a card that shows no pipeline');
    // GitHub's commit status is every check of the commit, which its checks page shows
    return actions.openOnServer(card.repoId, status.pipeline.kind === 'github' ? { sha: card.hash } : { pipelineId: status.pipeline.id });
  });
}
