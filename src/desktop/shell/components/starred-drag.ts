// The starred strip's drag: where a dragged tab or group
// lands, what slides aside to open its gap, hold to group, and the edit its drop asks main for. Pure: px along the strip as
// the drag found it, toward the strip's end.
import type { StarredEdit } from '../../preload/shell-channels';
import { groupKey, tabKey } from './starred-strip';

// The hold to group arms once the dragged tab has covered MERGE_COVER of a loose tab's width for MERGE_HOLD_MS.
export const MERGE_HOLD_MS = 250;
const MERGE_COVER = 0.4;
// Of the dragged item's width: out of a group past its end or its chip, and into one past them.
const GROUP_OUT = 0.2;
const GROUP_IN = 0.35;
// Of a neighbour's width the dragged item covers before it slides past: half, a loose tab a hold could take 70%, and one the
// hold counts on or armed 90%, so a slow drag can arm it.
const COVER_PAST = 0.5;
const COVER_HOLDABLE = 0.7;
const COVER_HELD = 0.9;

export interface DragSpan {
  readonly start: number;
  readonly size: number;
}

export type DragUnit =
  | ({ readonly kind: 'tab'; readonly id: string } & DragSpan)
  // the box spans the chip and the shown tabs; members: every chat of the group, the hidden ones too
  | ({ readonly kind: 'group'; readonly id: string; readonly collapsed: boolean; readonly chip: DragSpan; readonly tabs: readonly ({ readonly id: string } & DragSpan)[]; readonly members: readonly string[] } & DragSpan);

export interface DragModel {
  // the strip's units as the drag found them, in order
  readonly units: readonly DragUnit[];
  // a tab by its chat id, or a group by its id
  readonly dragged: { readonly kind: 'tab' | 'group'; readonly id: string };
  // px of a group box's margin on either side, and of its start margin after another group's box
  readonly margins: { readonly side: number; readonly afterGroup: number };
}

// What lies between a stop and the next: a tab, a group's chip, or a whole group a gap cannot enter.
type StopItem = { readonly kind: 'tab'; readonly id: string; readonly loose: boolean } | { readonly kind: 'chip' | 'unit'; readonly group: string };

export interface DragStop {
  // the group the gap is inside, null at the strip's level
  readonly group: string | null;
  // the key of the tab or group after the gap in its group or the strip, null at the end
  readonly before: string | null;
  // where the gap starts in the strip without the dragged item
  readonly p: number;
  readonly item: StopItem | null;
  // the index of the atom the gap opens before
  readonly gapAt: number;
}

export interface Hold {
  // the loose tab the hold counts on, since `since` ms
  readonly hover: string | null;
  readonly since: number;
  // the armed target
  readonly merge: string | null;
}

export const NO_HOLD: Hold = { hover: null, since: 0, merge: null };

export interface Landing {
  readonly stop: number;
  readonly hold: Hold;
  // the collapsed group whose chip is under the pointer
  readonly onto: string | null;
}

// Every box edge, chip and tab in document order: a group box's start (its key), its chip (c:), its tabs and its end (e:).
interface Atom {
  readonly key: string;
  readonly kind: 'tab' | 'box' | 'chip' | 'end';
  readonly group: string | null;
  readonly start: number;
  readonly size: number;
}

function atomsOf(model: DragModel): Atom[] {
  return model.units.flatMap((unit): Atom[] => (unit.kind === 'tab'
    ? [{ key: tabKey(unit.id), kind: 'tab', group: null, start: unit.start, size: unit.size }]
    : [
      { key: groupKey(unit.id), kind: 'box', group: null, start: unit.start, size: unit.size },
      { key: `c:${unit.id}`, kind: 'chip', group: unit.id, start: unit.chip.start, size: unit.chip.size },
      ...unit.tabs.map((each): Atom => ({ key: tabKey(each.id), kind: 'tab', group: unit.id, start: each.start, size: each.size })),
      { key: `e:${unit.id}`, kind: 'end', group: unit.id, start: unit.start + unit.size, size: 0 },
    ]));
}

// px a unit of `kind` keeps before itself after a unit of `prev`, and after itself; loose tabs keep none.
const startMargin = (model: DragModel, kind: DragUnit['kind'] | undefined, prev: DragUnit['kind'] | undefined): number =>
  (kind === 'group' ? (prev === 'group' ? model.margins.afterGroup : model.margins.side) : 0);
const endMargin = (model: DragModel, kind: DragUnit['kind'] | undefined): number => (kind === 'group' ? model.margins.side : 0);

const unitKey = (unit: DragUnit): string => (unit.kind === 'tab' ? tabKey(unit.id) : groupKey(unit.id));
const isDragged = (model: DragModel, unit: DragUnit): boolean => unit.kind === model.dragged.kind && unit.id === model.dragged.id;

// px the items after the dragged one move back by as its slot closes: from its start to the next unit's, less the margin that
// unit keeps once it follows the one before the dragged item; a tab in a group closes by its width.
function closingRoom(model: DragModel): number {
  const { start, size } = draggedSpan(model);
  const at = model.units.findIndex((unit) => isDragged(model, unit));
  if (at < 0) return size;
  const prev = model.units[at - 1]?.kind;
  const next = model.units[at + 1];
  const own = startMargin(model, model.dragged.kind, prev);
  return next ? next.start - start + own - startMargin(model, next.kind, prev) : own + size + endMargin(model, model.dragged.kind);
}

// The units a strip-level stop's gap lies between, the dragged one left out.
function stopNeighbours(model: DragModel, stop: DragStop): readonly [DragUnit | undefined, DragUnit | undefined] {
  const rest = model.units.filter((unit) => !isDragged(model, unit));
  const at = stop.before === null ? rest.length : rest.findIndex((unit) => unitKey(unit) === stop.before);
  return [rest[at - 1], rest[at]];
}

// px the items from a stop's gap on move by to open it: the dragged item's width, and at the strip's level its own margins and
// the change it makes to the next unit's.
function openingRoom(model: DragModel, stop: DragStop): number {
  const { size } = draggedSpan(model);
  if (stop.group !== null) return size;
  const [prev, next] = stopNeighbours(model, stop);
  const { kind } = model.dragged;
  return startMargin(model, kind, prev?.kind) + size + endMargin(model, kind) + startMargin(model, next?.kind, kind) - startMargin(model, next?.kind, prev?.kind);
}

// The first and last atom of the dragged item.
function sourceRange(model: DragModel, atoms: readonly Atom[]): readonly [number, number] {
  if (model.dragged.kind === 'tab') {
    const at = atoms.findIndex((atom) => atom.key === tabKey(model.dragged.id));
    return [at, at];
  }
  return [atoms.findIndex((atom) => atom.key === groupKey(model.dragged.id)), atoms.findIndex((atom) => atom.key === `e:${model.dragged.id}`)];
}

/**
 * Where the gap may sit, in order: before each loose tab and group, inside an expanded group, or a collapsed one the dragged tab
 * is shown in, before each tab and at its end, and at the strip's end; a dragged group stops only between units.
 */
export function dragStops(model: DragModel): DragStop[] {
  const atoms = atomsOf(model);
  const [, last] = sourceRange(model, atoms);
  const room = closingRoom(model);
  const indexOf = (key: string): number => atoms.findIndex((atom) => atom.key === key);
  const removed = (at: number): number => atoms[at]!.start - (at > last ? room : 0);
  const wholeUnits = model.dragged.kind === 'group';
  const stops: DragStop[] = [];
  for (const unit of model.units) {
    if (unit.kind === 'tab') {
      if (unit.id === model.dragged.id && !wholeUnits) continue;
      const at = indexOf(tabKey(unit.id));
      stops.push({ group: null, before: tabKey(unit.id), p: removed(at), item: { kind: 'tab', id: unit.id, loose: true }, gapAt: at });
      continue;
    }
    if (wholeUnits && unit.id === model.dragged.id) continue;
    // the open chat's tab shown beside its collapsed chip has its own place in the group
    const closed = wholeUnits || (unit.collapsed && !unit.tabs.some((each) => each.id === model.dragged.id));
    const box = indexOf(groupKey(unit.id));
    stops.push({ group: null, before: groupKey(unit.id), p: removed(box), item: { kind: closed ? 'unit' : 'chip', group: unit.id }, gapAt: box });
    if (closed) continue;
    for (const each of unit.tabs) {
      if (each.id === model.dragged.id) continue;
      const at = indexOf(tabKey(each.id));
      stops.push({ group: unit.id, before: tabKey(each.id), p: removed(at), item: { kind: 'tab', id: each.id, loose: false }, gapAt: at });
    }
    const end = indexOf(`e:${unit.id}`);
    stops.push({ group: unit.id, before: null, p: removed(end), item: null, gapAt: end });
  }
  // the strip's end: after the last loose tab or group box that is not the dragged item
  const [first] = sourceRange(model, atoms);
  let end = first >= 0 ? atoms[first]!.start : 0;
  for (let at = atoms.length - 1; at >= 0; at--) {
    const atom = atoms[at]!;
    if (at >= first && at <= last) continue;
    if (atom.kind === 'tab' && atom.group === null) end = atom.start + atom.size - (at > last ? room : 0);
    else if (atom.kind === 'end') end = removed(at);
    else continue;
    break;
  }
  stops.push({ group: null, before: null, p: end, item: null, gapAt: atoms.length });
  return stops;
}

// The stop at the dragged item's own place.
function ownStop(model: DragModel, stops: readonly DragStop[]): number {
  const home = model.dragged.kind === 'tab' ? model.units.find((unit) => unit.kind === 'group' && unit.tabs.some((each) => each.id === model.dragged.id)) : undefined;
  if (home?.kind === 'group') {
    const next = home.tabs[home.tabs.findIndex((each) => each.id === model.dragged.id) + 1];
    return stops.findIndex((stop) => stop.group === home.id && stop.before === (next ? tabKey(next.id) : null));
  }
  const next = model.units[model.units.findIndex((unit) => unit.kind === model.dragged.kind && unit.id === model.dragged.id) + 1];
  return stops.findIndex((stop) => stop.group === null && stop.before === (next ? unitKey(next) : null));
}

/** The landing a drag starts at: the dragged item's own place. */
export function startLanding(model: DragModel): Landing {
  return { stop: ownStop(model, dragStops(model)), hold: NO_HOLD, onto: null };
}

function coverOf(model: DragModel, item: StopItem, hold: Hold): number {
  if (model.dragged.kind === 'group' || item.kind !== 'tab' || !item.loose) return COVER_PAST;
  return item.id === hold.hover || item.id === hold.merge ? COVER_HELD : COVER_HOLDABLE;
}

/**
 * The stop the gap moves to from `at` once the dragged item's start is at `left`: past an item it covers enough of, and across
 * a group's end or chip only a fifth of its width out of the group and a third into the next.
 */
export function nextStop(model: DragModel, stops: readonly DragStop[], at: number, left: number, hold: Hold): number {
  const room = draggedSpan(model).size;
  const crossRight = (k: number): number => {
    const a = stops[k]!;
    if (!a.item) return a.p + GROUP_OUT * room;
    if (a.item.kind === 'chip') return stops[k + 1]!.p + GROUP_IN * room;
    return a.p + coverOf(model, a.item, hold) * (stops[k + 1]!.p - a.p);
  };
  const crossLeft = (k: number): number => {
    const a = stops[k - 1]!;
    if (!a.item) return a.p - GROUP_IN * room;
    if (a.item.kind === 'chip') return stops[k]!.p - GROUP_OUT * room;
    return stops[k]!.p - coverOf(model, a.item, hold) * (stops[k]!.p - a.p);
  };
  let k = at;
  while (k < stops.length - 1 && left > crossRight(k)) k++;
  if (k === at) while (k > 0 && left < crossLeft(k)) k--;
  return k;
}

// Px each atom is drawn moved by while the gap is at `stop`, by its index.
function shifter(model: DragModel, atoms: readonly Atom[], stop: DragStop | undefined): (at: number) => number {
  const [, last] = sourceRange(model, atoms);
  const closing = closingRoom(model);
  const opening = stop ? openingRoom(model, stop) : 0;
  return (at) => (at > last ? -closing : 0) + (stop && at >= stop.gapAt ? opening : 0);
}

/**
 * Px every atom is drawn moved by for `landing`, by key: a tab or group box (its tabKey or groupKey), a chip (c:<group>) or a
 * group box's end (e:<group>).
 */
export function shiftMap(model: DragModel, landing: Landing): ReadonlyMap<string, number> {
  const atoms = atomsOf(model);
  const shift = shifter(model, atoms, dragStops(model)[landing.stop]);
  return new Map(atoms.map((atom, at) => [atom.key, shift(at)]));
}

/** The group `landing`'s gap is inside, whose raised member the dragged tab is drawn as; none on a collapsed chip. */
export function landingGroup(model: DragModel, landing: Landing): string | null {
  return landing.onto === null ? (dragStops(model)[landing.stop]?.group ?? null) : null;
}

/** The dragged item's span as the drag found it. */
export function draggedSpan(model: DragModel): DragSpan {
  const atoms = atomsOf(model);
  const [first, last] = sourceRange(model, atoms);
  const start = atoms[first]?.start ?? 0;
  return { start, size: atoms[last]?.kind === 'end' ? atoms[last]!.start - start : (atoms[first]?.size ?? 0) };
}

/** The dragged item's start once it settles in `landing`'s gap, past the start margin it keeps there. */
export function gapStart(model: DragModel, landing: Landing): number {
  const stop = dragStops(model)[landing.stop];
  if (!stop) return draggedSpan(model).start;
  if (stop.group !== null) return stop.p;
  const [prev, next] = stopNeighbours(model, stop);
  const edge = next ? stop.p - startMargin(model, next.kind, prev?.kind) : stop.p + endMargin(model, prev?.kind);
  return edge + startMargin(model, model.dragged.kind, prev?.kind);
}

/** The loose tab the dragged tab starting at `left` covers most, once it covers 40% of its width; a dragged group takes none. */
export function mergeCandidate(model: DragModel, landing: Landing, left: number): string | null {
  if (model.dragged.kind === 'group') return null;
  const atoms = atomsOf(model);
  const shift = shifter(model, atoms, dragStops(model)[landing.stop]);
  const right = left + draggedSpan(model).size;
  let best: string | null = null;
  let bestCover = MERGE_COVER;
  atoms.forEach((atom, at) => {
    if (atom.kind !== 'tab' || atom.group !== null || atom.key === tabKey(model.dragged.id)) return;
    const start = atom.start + shift(at);
    const cover = (Math.min(right, start + atom.size) - Math.max(left, start)) / atom.size;
    if (cover >= bestCover) {
      best = atom.key.slice(2);
      bestCover = cover;
    }
  });
  return best;
}

/** The hold after a move over `candidate` at `now` ms: a new candidate restarts the count, and one counted on long enough arms. */
export function holdStep(hold: Hold, candidate: string | null, now: number): Hold {
  if (candidate !== (hold.merge ?? hold.hover)) return candidate === null ? NO_HOLD : { hover: candidate, since: now, merge: null };
  if (hold.merge === null && hold.hover !== null && now - hold.since >= MERGE_HOLD_MS) return { ...hold, merge: hold.hover };
  return hold;
}

/** The collapsed group whose chip, where it is drawn, is under the pointer at `pointer`; a dragged group lands on none. */
export function ontoChip(model: DragModel, landing: Landing, pointer: number): string | null {
  if (model.dragged.kind === 'group') return null;
  const atoms = atomsOf(model);
  const shift = shifter(model, atoms, dragStops(model)[landing.stop]);
  for (const unit of model.units) {
    if (unit.kind !== 'group' || !unit.collapsed) continue;
    const at = atoms.findIndex((atom) => atom.key === `c:${unit.id}`);
    const start = unit.chip.start + shift(at);
    if (pointer >= start && pointer < start + unit.chip.size) return unit.id;
  }
  return null;
}

/**
 * The landing after a move: a collapsed chip under the pointer holds the gap where it is and takes no hold; otherwise the hold
 * counts on the loose tab the dragged tab covers most and the gap follows the dragged item's start, and an armed hold ends when
 * the gap moves.
 */
export function landStep(model: DragModel, landing: Landing, move: { readonly pointer: number; readonly left: number; readonly now: number }): Landing {
  const onto = ontoChip(model, landing, move.pointer);
  if (onto !== null) return { stop: landing.stop, hold: NO_HOLD, onto };
  let hold = holdStep(landing.hold, mergeCandidate(model, landing, move.left), move.now);
  const stop = nextStop(model, dragStops(model), landing.stop, move.left, hold);
  if (stop !== landing.stop && hold.merge !== null) hold = NO_HOLD;
  return { stop, hold, onto: null };
}

// The first chat from the unit at `index` on that is not the dragged one; null at the end.
function firstChatFrom(model: DragModel, index: number): string | null {
  for (const unit of model.units.slice(index)) {
    const ids = unit.kind === 'tab' ? [unit.id] : unit.members;
    const id = ids.find((each) => each !== model.dragged.id);
    if (id !== undefined) return id;
  }
  return null;
}

// The chat a landing goes before: a tab's own, a group's first, or past a group's end the next unit's first.
function chatBefore(model: DragModel, stop: DragStop): string | null {
  if (stop.before?.startsWith('t:')) return stop.before.slice(2);
  const groupId = stop.before?.slice(2) ?? stop.group;
  if (groupId === null) return null;
  const index = model.units.findIndex((unit) => unit.kind === 'group' && unit.id === groupId);
  return firstChatFrom(model, stop.before === null ? index + 1 : index);
}

/**
 * The edit a drop at `landing` asks main for: an armed hold makes a group of its target then the dragged tab, a collapsed chip
 * takes the tab at its group's end, and the gap places the tab in the group it is inside or in none, or the group between
 * units. Undefined where the drop changes nothing.
 */
export function landingEdit(model: DragModel, landing: Landing): StarredEdit | undefined {
  const { dragged } = model;
  if (dragged.kind === 'tab' && landing.hold.merge !== null) return { kind: 'newGroup', chatId: landing.hold.merge, with: dragged.id };
  if (dragged.kind === 'tab' && landing.onto !== null) {
    const index = model.units.findIndex((unit) => unit.kind === 'group' && unit.id === landing.onto);
    const unit = model.units[index];
    if (unit?.kind === 'group' && unit.members.at(-1) === dragged.id) return undefined;
    return { kind: 'move', chatId: dragged.id, before: firstChatFrom(model, index + 1), groupId: landing.onto };
  }
  const stops = dragStops(model);
  const stop = stops[landing.stop];
  if (!stop || landing.stop === ownStop(model, stops)) return undefined;
  if (dragged.kind === 'group') return { kind: 'moveGroup', groupId: dragged.id, before: chatBefore(model, stop) };
  return { kind: 'move', chatId: dragged.id, before: chatBefore(model, stop), groupId: stop.group };
}

const px = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * A clip-path for the merge target's contour, its SVG spanning `box`, that hides it under the dragged tab spanning `over`
 * from a px inside each of its edges; undefined where they do not meet.
 */
export function clipUnder(box: DragSpan, over: DragSpan): string | undefined {
  const a = px(Math.max(0, over.start - box.start + 1));
  const b = px(Math.min(box.size, over.start + over.size - box.start - 1));
  if (b <= a) return undefined;
  const w = px(box.size);
  return `polygon(evenodd, 0 0, ${w}px 0, ${w}px 100%, 0 100%, 0 0, ${a}px 0, ${a}px 100%, ${b}px 100%, ${b}px 0, ${a}px 0)`;
}
