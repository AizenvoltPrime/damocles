import type { NoticeTone } from '../connection-notice';

/** The rail's latest refusal; any later action on the rail clears it. */
export interface RailRefusal {
  readonly text: string;
  readonly code?: string;
  readonly action?: { readonly label: string; readonly run: () => Promise<void> };
}

/** What the project rail has to say in the work column's notices card. */
export interface RailNotices {
  readonly refusal?: RailRefusal | undefined;
  readonly reopening?: { readonly name: string; readonly distro: string } | undefined;
  // what Project look… saved, until the next project menu opens
  readonly lookSaved: string;
}

export interface WslReopenNotice {
  readonly projectKey: string;
  readonly projectName: string;
  readonly distro: string;
}

export interface NoticeSources {
  // the selected project's saved host's connection or pending switch, while the sidebar shows it
  readonly hostTone: NoticeTone | undefined;
  readonly rail: RailNotices;
  readonly wsl: WslReopenNotice | undefined;
}

export type SidebarNotice =
  | { readonly key: 'host'; readonly kind: 'host'; readonly tone: NoticeTone }
  | { readonly key: 'refusal'; readonly kind: 'refusal'; readonly tone: 'danger'; readonly refusal: RailRefusal }
  | { readonly key: 'reopening'; readonly kind: 'reopening'; readonly tone: 'info'; readonly name: string; readonly distro: string }
  | { readonly key: `wsl:${string}`; readonly kind: 'wsl'; readonly tone: 'info'; readonly wsl: WslReopenNotice }
  | { readonly key: 'lookSaved'; readonly kind: 'lookSaved'; readonly tone: 'success'; readonly text: string };

/** The card's notices, in the order Previous and Next step through them. */
export function sidebarNotices(sources: NoticeSources): SidebarNotice[] {
  const { hostTone, rail, wsl } = sources;
  return [
    ...(hostTone ? [{ key: 'host', kind: 'host', tone: hostTone } as const] : []),
    ...(rail.refusal ? [{ key: 'refusal', kind: 'refusal', tone: 'danger', refusal: rail.refusal } as const] : []),
    ...(rail.reopening ? [{ key: 'reopening', kind: 'reopening', tone: 'info', name: rail.reopening.name, distro: rail.reopening.distro } as const] : []),
    ...(wsl ? [{ key: `wsl:${wsl.projectKey}`, kind: 'wsl', tone: 'info', wsl } as const] : []),
    ...(rail.lookSaved ? [{ key: 'lookSaved', kind: 'lookSaved', tone: 'success', text: rail.lookSaved } as const] : []),
  ];
}

const SEVERITY: Readonly<Record<NoticeTone, number>> = { success: 0, info: 1, warning: 2, danger: 3 };

/**
 * The notice the card shows once the list changed: one that just arrived, since it answers what the user just did, or one whose
 * tone got worse (a host gone from offline to failed) unless focus is in the card, which only hears it; else the one shown
 * before, where it went; else the one now in its place.
 */
export function shownAfter(before: readonly Pick<SidebarNotice, 'key' | 'tone'>[], shownKey: string | undefined, shownIndex: number, after: readonly SidebarNotice[], focused: boolean): number {
  if (after.length === 0) return 0;
  const arrived = after.findIndex((notice) => {
    const was = before.find((candidate) => candidate.key === notice.key);
    return was === undefined || (!focused && SEVERITY[notice.tone] > SEVERITY[was.tone]);
  });
  if (arrived >= 0) return arrived;
  const kept = after.findIndex((notice) => notice.key === shownKey);
  return kept >= 0 ? kept : Math.min(shownIndex, after.length - 1);
}

/** Previous and Next go round. */
export function stepped(index: number, delta: -1 | 1, count: number): number {
  return count === 0 ? 0 : (index + delta + count) % count;
}
