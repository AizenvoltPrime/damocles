// The starred strip's groups as pure data: its units in visual order, roving stops, Chrome's key moves, a collapsed
// group's status and the chips' accessible names.
import { isTagTone, type TagColor } from '@shared/tag-colors';
import { TONE_HUES } from '@shared/tone-hues';
import type { ChatStatus } from '@shared/types/session';
import type { ShellStarredGroup, StarredEdit } from '../../preload/shell-channels';

/** A starred tab as the strip draws it. */
export interface StarredTabView {
  readonly id: string;
  readonly title: string;
  // absent while main knows no run state of the chat
  readonly status?: ChatStatus;
  // the project's name, for a chat of a project that is not selected
  readonly project?: string;
  readonly offline: boolean;
  // the chat holds a draft
  readonly draft: boolean;
  // its group, where it is drawn, as text, and where the chat is and whether its host is connected: the tooltip's lines after
  // the title, and the description
  readonly details: readonly string[];
}

export type StripUnit =
  | { readonly kind: 'tab'; readonly id: string }
  // members: every chat of the group main published; shown: the ones the strip draws, which is only the open chat while collapsed,
  // and the one a drag's start opened another chat from until the drag ends
  | { readonly kind: 'group'; readonly group: ShellStarredGroup; readonly members: readonly string[]; readonly shown: readonly string[] };

/**
 * The strip's units: each loose tab and each group, in main's order; a star of a group main did not publish is loose. `kept`
 * stays beside its collapsed chip as the open chat does.
 */
export function stripUnits(stars: readonly { readonly id: string; readonly groupId?: string }[], groups: readonly ShellStarredGroup[], selectedChatId: string | undefined, kept?: string): StripUnit[] {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const units: StripUnit[] = [];
  for (const star of stars) {
    const group = star.groupId === undefined ? undefined : byId.get(star.groupId);
    const last = units.at(-1);
    if (!group) units.push({ kind: 'tab', id: star.id });
    else if (last?.kind === 'group' && last.group.id === group.id) units[units.length - 1] = { ...last, members: [...last.members, star.id] };
    else units.push({ kind: 'group', group, members: [star.id], shown: [] });
  }
  return units.map((unit) => (unit.kind === 'tab' ? unit : { ...unit, shown: unit.group.collapsed ? unit.members.filter((id) => id === selectedChatId || id === kept) : unit.members }));
}

export const tabKey = (id: string): string => `t:${id}`;
export const groupKey = (id: string): string => `g:${id}`;

/** The roving stops in visual order: each chip and each shown tab. */
export function rovingKeys(units: readonly StripUnit[]): string[] {
  return units.flatMap((unit) => (unit.kind === 'tab' ? [tabKey(unit.id)] : [groupKey(unit.group.id), ...unit.shown.map(tabKey)]));
}

export function shownTabIds(units: readonly StripUnit[]): string[] {
  return units.flatMap((unit) => (unit.kind === 'tab' ? [unit.id] : unit.shown));
}

const firstOf = (unit: StripUnit): string => (unit.kind === 'tab' ? unit.id : unit.members[0]!);
// the first chat after the unit at `index`, null at the end
const firstAfter = (units: readonly StripUnit[], index: number): string | null => {
  const next = units[index + 1];
  return next ? firstOf(next) : null;
};
const unitOf = (units: readonly StripUnit[], chatId: string): number => units.findIndex((unit) => (unit.kind === 'tab' ? unit.id === chatId : unit.members.includes(chatId)));

/**
 * A tab's one-step move, as Chrome's: a group's edge tab leaves it, a loose tab joins an expanded group it reaches and passes a
 * collapsed one whole; undefined at the strip's end.
 */
export function tabMove(units: readonly StripUnit[], chatId: string, delta: -1 | 1): StarredEdit | undefined {
  const at = unitOf(units, chatId);
  const unit = units[at];
  if (!unit) return undefined;
  if (unit.kind === 'group') {
    const { members, shown } = unit;
    const groupId = unit.group.id;
    const index = members.indexOf(chatId);
    // the edge as drawn: the open chat beside a collapsed chip is both
    if (delta < 0 && shown.indexOf(chatId) === 0) {
      const other = members.find((id) => id !== chatId);
      return { kind: 'move', chatId, before: other ?? firstAfter(units, at), groupId: null };
    }
    if (delta > 0 && shown.indexOf(chatId) === shown.length - 1) return { kind: 'move', chatId, before: firstAfter(units, at), groupId: null };
    return { kind: 'move', chatId, before: delta < 0 ? members[index - 1]! : (members[index + 2] ?? firstAfter(units, at)), groupId };
  }
  const neighbour = units[at + delta];
  if (!neighbour) return undefined;
  if (neighbour.kind === 'tab') return { kind: 'move', chatId, before: delta < 0 ? neighbour.id : firstAfter(units, at + 1), groupId: null };
  if (neighbour.group.collapsed) return { kind: 'move', chatId, before: delta < 0 ? firstOf(neighbour) : firstAfter(units, at + 1), groupId: null };
  return { kind: 'move', chatId, before: delta < 0 ? firstAfter(units, at) : firstOf(neighbour), groupId: neighbour.group.id };
}

/** A group's one-step move past its neighbouring unit; undefined at the strip's end. */
export function groupMove(units: readonly StripUnit[], groupId: string, delta: -1 | 1): StarredEdit | undefined {
  const at = units.findIndex((unit) => unit.kind === 'group' && unit.group.id === groupId);
  const neighbour = units[at + delta];
  if (at < 0 || !neighbour) return undefined;
  return { kind: 'moveGroup', groupId, before: delta < 0 ? firstOf(neighbour) : firstAfter(units, at + 1) };
}

export interface HiddenStatus {
  readonly kind: 'waiting' | 'running';
  readonly count: number;
}

/**
 * What a collapsed group's hidden chats are doing, waiting winning over running; the open chat beside the chip shows its own
 * state, and an offline chat counts for neither.
 */
export function hiddenStatus(unit: Extract<StripUnit, { kind: 'group' }>, chats: ReadonlyMap<string, { readonly status?: ChatStatus; readonly offline: boolean }>): HiddenStatus | undefined {
  if (!unit.group.collapsed) return undefined;
  const hidden = unit.members.filter((id) => !unit.shown.includes(id)).map((id) => chats.get(id)).filter((chat) => chat !== undefined && !chat.offline);
  const waiting = hidden.filter((chat) => chat!.status === 'waiting').length;
  const running = hidden.filter((chat) => chat!.status === 'running').length;
  return waiting > 0 ? { kind: 'waiting', count: waiting } : running > 0 ? { kind: 'running', count: running } : undefined;
}

type Translate = (key: string, named: Record<string, unknown>, plural?: number) => string;

/** The group's name, or "Unnamed <hue> group" for an unnamed one. */
export function groupName(group: ShellStarredGroup, t: Translate): string {
  return group.name ?? t(`chats.starredGroups.unnamed.${hueOf(group.color)}`, {});
}

const hueOf = (color: TagColor): string => (isTagTone(color) ? TONE_HUES[color] : 'custom');

/** A chip's accessible name: "Auth, group, 2 chats", with ", 1 needs you" or ", 1 running" while collapsed. */
export function chipName(group: ShellStarredGroup, count: number, status: HiddenStatus | undefined, t: Translate): string {
  const name = t('chats.starredGroups.chip', { name: groupName(group, t), n: count }, count);
  if (!status) return name;
  return `${name}, ${t(status.kind === 'waiting' ? 'chats.group.needsYou' : 'chats.group.running', { n: status.count }, status.count)}`;
}
