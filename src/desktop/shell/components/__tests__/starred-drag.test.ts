import { describe, expect, it } from 'vitest';
import {
  clipUnder,
  dragStops,
  holdStep,
  landingEdit,
  landStep,
  MERGE_HOLD_MS,
  mergeCandidate,
  NO_HOLD,
  nextStop,
  ontoChip,
  gapStart,
  shiftMap,
  startLanding,
  type DragModel,
  type DragUnit,
  type Landing,
} from '../starred-drag';

// The starred strip's drag: px along the strip as it was when the drag started.

const tab = (id: string, start: number, size = 100): DragUnit => ({ kind: 'tab', id, start, size });
// a group's chip is 20px wide with 12px after it, its tabs 100px each from there
function group(id: string, start: number, ids: readonly string[], options: { collapsed?: boolean; shown?: readonly string[] } = {}): DragUnit {
  const shown = options.shown ?? (options.collapsed ? [] : ids);
  const tabs = shown.map((each, index) => ({ id: each, start: start + 32 + index * 100, size: 100 }));
  const size = shown.length > 0 ? 32 + shown.length * 100 : 32;
  return { kind: 'group', id, collapsed: options.collapsed === true, start, size, chip: { start, size: 20 }, tabs, members: ids };
}

// a group box's mx-1 and, after another group, its ms-3.5, at 16px to the rem
const model = (units: readonly DragUnit[], dragged: DragModel['dragged']): DragModel => ({ units, dragged, margins: { side: 4, afterGroup: 14 } });
const shiftOf = (drag: DragModel, landing: Landing, key: string): number => shiftMap(drag, landing).get(key) ?? 0;

// Moves the drag's left edge to `left` with the pointer `grab` px into it, `now` ms into the drag.
function move(drag: DragModel, landing: Landing, left: number, now = 0, grab = 50): Landing {
  return landStep(drag, landing, { pointer: left + grab, left, now });
}

describe('the starred drag', () => {
  // [G: chip 0-20, t1 32-132, t2 132-232] then x 236-336
  const G = group('g', 0, ['t1', 't2']);

  it('takes a tab out past a group\'s end only a fifth of its width out, and into one only a third of its width in', () => {
    const out = model([G, tab('x', 236)], { kind: 'tab', id: 't2' });
    const stops = dragStops(out);
    const end = startLanding(out).stop;
    expect(stops[end]).toMatchObject({ group: 'g', before: null });
    expect(nextStop(out, stops, end, 132 + 19, NO_HOLD)).toBe(end);
    expect(stops[nextStop(out, stops, end, 132 + 21, NO_HOLD)]).toMatchObject({ group: null, before: 't:x' });

    const into = model([G, tab('x', 236)], { kind: 'tab', id: 'x' });
    const inStops = dragStops(into);
    const rowEnd = startLanding(into).stop;
    expect(inStops[rowEnd]).toMatchObject({ group: null, before: null });
    expect(nextStop(into, inStops, rowEnd, 232 - 34, NO_HOLD)).toBe(rowEnd);
    expect(inStops[nextStop(into, inStops, rowEnd, 232 - 36, NO_HOLD)]).toMatchObject({ group: 'g', before: null });
  });

  it('takes a tab out past a group\'s chip a fifth of its width out, and in past it a third of its width in', () => {
    const out = model([G, tab('x', 236)], { kind: 'tab', id: 't1' });
    const stops = dragStops(out);
    const first = startLanding(out).stop;
    expect(stops[first]).toMatchObject({ group: 'g', before: 't:t2', p: 32 });
    expect(nextStop(out, stops, first, 32 - 19, NO_HOLD)).toBe(first);
    expect(stops[nextStop(out, stops, first, 32 - 21, NO_HOLD)]).toMatchObject({ group: null, before: 'g:g' });

    // y 0-100 then [G: chip 104-124, t1 136-236]
    const into = model([tab('y', 0), group('g', 104, ['t1'])], { kind: 'tab', id: 'y' });
    const inStops = dragStops(into);
    const before = startLanding(into).stop;
    expect(inStops[before]).toMatchObject({ group: null, before: 'g:g' });
    expect(nextStop(into, inStops, before, 36 + 34, NO_HOLD)).toBe(before);
    expect(inStops[nextStop(into, inStops, before, 36 + 36, NO_HOLD)]).toMatchObject({ group: 'g', before: 't:t1' });
  });

  it('slides a neighbour past at half its width, a loose tab a hold could take at 70%, and 90% while a hold counts on it', () => {
    const loose = model([tab('a', 0), tab('b', 100), tab('c', 200)], { kind: 'tab', id: 'a' });
    const stops = dragStops(loose);
    expect(nextStop(loose, stops, 0, 69, NO_HOLD)).toBe(0);
    expect(nextStop(loose, stops, 0, 71, NO_HOLD)).toBe(1);
    expect(nextStop(loose, stops, 0, 89, { hover: 'b', since: 0, merge: null })).toBe(0);
    expect(nextStop(loose, stops, 0, 91, { hover: 'b', since: 0, merge: null })).toBe(1);
    expect(nextStop(loose, stops, 0, 89, { hover: null, since: 0, merge: 'b' })).toBe(0);

    // members are no merge target, so they slide at half
    const members = model([group('g', 0, ['a', 'b', 'c'])], { kind: 'tab', id: 'a' });
    const memberStops = dragStops(members);
    const at = startLanding(members).stop;
    expect(memberStops[at]).toMatchObject({ before: 't:b', p: 32 });
    expect(nextStop(members, memberStops, at, 32 + 49, NO_HOLD)).toBe(at);
    expect(nextStop(members, memberStops, at, 32 + 51, NO_HOLD)).toBe(at + 1);

    // a dragged group passes a loose tab at half
    const whole = model([group('g', 4, ['t1']), tab('x', 140)], { kind: 'group', id: 'g' });
    const wholeStops = dragStops(whole);
    expect(nextStop(whole, wholeStops, 0, 49, NO_HOLD)).toBe(0);
    expect(nextStop(whole, wholeStops, 0, 51, NO_HOLD)).toBe(1);
  });

  it('drops a chip\'s group only between groups and loose tabs, never inside a group', () => {
    const drag = model([tab('a', 0), group('g1', 104, ['t1', 't2']), group('g2', 354, ['t3'])], { kind: 'group', id: 'g2' });
    const stops = dragStops(drag);
    expect(stops.map((stop) => [stop.group, stop.before])).toEqual([[null, 't:a'], [null, 'g:g1'], [null, null]]);
    // past g1's middle the gap goes before it
    let landing = startLanding(drag);
    expect(landing.stop).toBe(2);
    landing = move(drag, landing, 336 - 0.5 * 232 - 1);
    expect(landing.stop).toBe(1);
    expect(landingEdit(drag, landing)).toEqual({ kind: 'moveGroup', groupId: 'g2', before: 't1' });
  });

  it('opens the gap where the drag lands: the slot it left closes and the items after the gap slide on by its room', () => {
    // a 0-100, then [g1: chip 104-124, t2 136-236, t3 236-336], then t6 340-440
    const drag = model([tab('a', 0), group('g1', 104, ['t2', 't3']), tab('t6', 340)], { kind: 'tab', id: 'a' });
    const stops = dragStops(drag);
    const between = stops.findIndex((stop) => stop.group === 'g1' && stop.before === 't:t3');
    const landing: Landing = { stop: between, hold: NO_HOLD, onto: null };
    expect(shiftOf(drag, landing, 'g:g1')).toBe(-100);
    expect(shiftOf(drag, landing, 't:t2')).toBe(-100);
    expect(shiftOf(drag, landing, 't:t3')).toBe(0);
    expect(shiftOf(drag, landing, 'e:g1')).toBe(0);
    expect(shiftOf(drag, landing, 't:t6')).toBe(0);
    expect(landingEdit(drag, landing)).toEqual({ kind: 'move', chatId: 'a', before: 't3', groupId: 'g1' });
    // where it started, nothing moves and the drop changes nothing
    const home = startLanding(drag);
    for (const key of ['g:g1', 't:t2', 't:t3', 'e:g1', 't:t6']) expect(shiftOf(drag, home, key), key).toBe(0);
    expect(landingEdit(drag, home)).toBeUndefined();
  });

  it('rings a collapsed chip under the pointer, joining the tab at its group\'s end with nothing sliding', () => {
    // a 0-100, [g: chip 104-124, collapsed], x 140-240
    const drag = model([tab('a', 0), group('g', 104, ['t1', 't2'], { collapsed: true }), tab('x', 140)], { kind: 'tab', id: 'x' });
    expect(ontoChip(drag, startLanding(drag), 110)).toBe('g');
    expect(ontoChip(drag, startLanding(drag), 130)).toBeNull();
    const landing = landStep(drag, startLanding(drag), { pointer: 110, left: 60, now: 0 });
    expect(landing.onto).toBe('g');
    expect(landing.stop).toBe(startLanding(drag).stop);
    expect(landingEdit(drag, landing)).toEqual({ kind: 'move', chatId: 'x', before: null, groupId: 'g' });
    // a dragged group never lands on a chip
    const whole = model([group('g', 4, ['t1'], { collapsed: true }), group('h', 54, ['t2'])], { kind: 'group', id: 'h' });
    expect(ontoChip(whole, startLanding(whole), 10)).toBeNull();
  });

  // a 0-100, [g1: 104-336], [g2: 354-486], t6 490-590
  const GROUPS = [tab('a', 0), group('g1', 104, ['t1', 't2']), group('g2', 354, ['t3']), tab('t6', 490)];

  it('closes a dragged group\'s slot and opens its gap by its box and the margins its neighbours give it there', () => {
    const drag = model(GROUPS, { kind: 'group', id: 'g2' });
    const before = startLanding(drag);
    expect(shiftMap(drag, before).get('g:g1')).toBe(0);
    // before g1, after a loose tab: its mx-1 each side, and g1 then follows a group, so its start margin grows to 0.875rem
    const landing = { ...before, stop: dragStops(drag).findIndex((stop) => stop.before === 'g:g1') };
    expect(shiftMap(drag, landing).get('g:g1')).toBe(4 + 132 + 4 + 14 - 4);
    // the slot it left after g1 closes by its box, its ms-3.5 and its me-1, and t6 holds still
    expect(shiftMap(drag, landing).get('t:t6')).toBe(0);
    expect(gapStart(drag, landing)).toBe(104);
    // at the strip's end, after t6: its mx-1 each side
    const end = { ...before, stop: dragStops(drag).length - 1 };
    expect(shiftMap(drag, end).get('t:t6')).toBe(-150);
    expect(gapStart(drag, end)).toBe(590 - 150 + 4);
  });

  // A pointer on a collapsed chip rings it and adds the tab at its group's end
  it('takes no hold while the pointer is on a collapsed chip, though the dragged tab covers a loose tab long enough', () => {
    // a 0-100, [g: chip 104-124, collapsed], x 140-240
    const drag = model([tab('a', 0), group('g', 104, ['t1', 't2'], { collapsed: true }), tab('x', 140)], { kind: 'tab', id: 'x' });
    // x 40-140 covers 60% of a, the pointer 70px into it on g's chip
    let landing = landStep(drag, startLanding(drag), { pointer: 110, left: 40, now: 0 });
    landing = landStep(drag, landing, { pointer: 110, left: 40, now: MERGE_HOLD_MS + 50 });
    expect(landing).toMatchObject({ onto: 'g', hold: NO_HOLD });
    expect(landingEdit(drag, landing)).toEqual({ kind: 'move', chatId: 'x', before: null, groupId: 'g' });
  });

  it('keeps the open member of a collapsed group in its group where its drag started, and takes it out a fifth of its width past the end', () => {
    // a 0-100, [g: chip 104-124, collapsed, its open member t2 136-236], x 240-340
    const drag = model([tab('a', 0), group('g', 104, ['t1', 't2'], { collapsed: true, shown: ['t2'] }), tab('x', 240)], { kind: 'tab', id: 't2' });
    const stops = dragStops(drag);
    const home = startLanding(drag);
    expect(stops[home.stop]).toMatchObject({ group: 'g', before: null });
    // past the drag threshold, released where it started: nothing changes and the group line stays
    const jittered = landStep(drag, home, { pointer: 196, left: 146, now: 0 });
    expect(jittered.stop).toBe(home.stop);
    expect(landingEdit(drag, jittered)).toBeUndefined();
    for (const [key, px] of shiftMap(drag, jittered)) expect(px, key).toBe(0);
    expect(nextStop(drag, stops, home.stop, 136 + 19, NO_HOLD)).toBe(home.stop);
    expect(stops[nextStop(drag, stops, home.stop, 136 + 21, NO_HOLD)]).toMatchObject({ group: null, before: 't:x' });
  });

  describe('hold to group', () => {
    const loose = model([tab('a', 0), tab('b', 100), tab('c', 200)], { kind: 'tab', id: 'c' });

    it('counts a loose tab the dragged tab covers 40% of, and arms it after 0.25 s, slow movement counting on', () => {
      let landing = startLanding(loose);
      landing = move(loose, landing, 159, 0);
      expect(landing.hold).toEqual({ hover: 'b', since: 0, merge: null });
      landing = move(loose, landing, 150, 100);
      landing = move(loose, landing, 145, MERGE_HOLD_MS - 1);
      expect(landing.hold.merge).toBeNull();
      landing = move(loose, landing, 140, MERGE_HOLD_MS);
      expect(landing.hold).toEqual({ hover: 'b', since: 0, merge: 'b' });
      // arming moves nothing
      expect(landing.stop).toBe(startLanding(loose).stop);
      expect(landingEdit(loose, landing)).toEqual({ kind: 'newGroup', chatId: 'b', with: 'c' });
    });

    it('cancels when the cover falls below 40%', () => {
      let landing = move(loose, startLanding(loose), 150, 0);
      landing = move(loose, landing, 150, MERGE_HOLD_MS);
      expect(landing.hold.merge).toBe('b');
      landing = move(loose, landing, 161, MERGE_HOLD_MS + 10);
      expect(landing.hold).toEqual(NO_HOLD);
    });

    it('takes the tab covered most, restarting the count when that changes', () => {
      const drag = model([tab('a', 0), tab('b', 100), tab('c', 200), tab('d', 300)], { kind: 'tab', id: 'd' });
      // covering b 55% and c 45%
      expect(mergeCandidate(drag, startLanding(drag), 145)).toBe('b');
      expect(mergeCandidate(drag, startLanding(drag), 155)).toBe('c');
      expect(holdStep({ hover: 'b', since: 0, merge: null }, 'c', 200)).toEqual({ hover: 'c', since: 200, merge: null });
      expect(holdStep({ hover: 'b', since: 0, merge: 'b' }, 'c', 300)).toEqual({ hover: 'c', since: 300, merge: null });
      expect(holdStep({ hover: 'b', since: 0, merge: null }, null, 300)).toEqual(NO_HOLD);
    });

    it('never takes a tab in a group, nor a tab for a dragged group', () => {
      const drag = model([group('g', 0, ['t1']), tab('x', 136)], { kind: 'tab', id: 'x' });
      expect(mergeCandidate(drag, startLanding(drag), 40)).toBeNull();
      const whole = model([tab('a', 0), group('g', 104, ['t1'])], { kind: 'group', id: 'g' });
      expect(mergeCandidate(whole, startLanding(whole), 10)).toBeNull();
    });
  });

  it('leaves a group the dragged tab came from when it lands outside every group', () => {
    const drag = model([group('g', 0, ['t1', 't2']), tab('x', 236)], { kind: 'tab', id: 't1' });
    const stops = dragStops(drag);
    const landing: Landing = { stop: stops.findIndex((stop) => stop.group === null && stop.before === null), hold: NO_HOLD, onto: null };
    expect(landingEdit(drag, landing)).toEqual({ kind: 'move', chatId: 't1', before: null, groupId: null });
    // before its own group, it goes before the group's other first chat
    const ahead: Landing = { stop: stops.findIndex((stop) => stop.before === 'g:g'), hold: NO_HOLD, onto: null };
    expect(landingEdit(drag, ahead)).toEqual({ kind: 'move', chatId: 't1', before: 't2', groupId: null });
  });

  it('clips the merge target\'s outline under the dragged tab, from a px inside its edges', () => {
    expect(clipUnder({ start: 92, size: 116 }, { start: 140, size: 100 })).toBe('polygon(evenodd, 0 0, 116px 0, 116px 100%, 0 100%, 0 0, 49px 0, 49px 100%, 116px 100%, 116px 0, 49px 0)');
    expect(clipUnder({ start: 92, size: 116 }, { start: 0, size: 140 })).toBe('polygon(evenodd, 0 0, 116px 0, 116px 100%, 0 100%, 0 0, 0px 0, 0px 100%, 47px 100%, 47px 0, 0px 0)');
    expect(clipUnder({ start: 92, size: 116 }, { start: 300, size: 100 })).toBeUndefined();
  });
});
