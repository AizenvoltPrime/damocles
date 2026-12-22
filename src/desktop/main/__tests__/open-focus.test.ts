import { beforeEach, describe, expect, it } from 'vitest';
import { OpenFocus, type FocusAsk } from '../open-focus';

let told: number[];
let focus: OpenFocus;

beforeEach(() => {
  told = [];
  focus = new OpenFocus((ask) => told.push(ask.serial));
});

const key = (name: string, over: { type?: 'keyDown' | 'keyUp'; isAutoRepeat?: boolean } = {}, inShell = false): void => focus.keyInput({ type: 'keyDown', key: name, isAutoRepeat: false, ...over }, inShell);

describe('the focus of an open that reads before it shows', () => {
  it('goes to the open once it shows when the user did nothing meanwhile, and the shell heard of the ask', () => {
    const ask = focus.ask();
    expect(told).toEqual([ask.serial]);
    expect(focus.show(ask)).toBe('focused');
  });

  it.each<[string, () => void]>([
    ['a key typed in a chat, a page view or a popup', () => key('h')],
    ['Enter in a chat', () => key('Enter')],
    ['a click in any page', () => focus.mouseInput({ type: 'mouseDown', clickCount: 1 })],
    ['a click whose count the event leaves out', () => focus.mouseInput({ type: 'mouseDown' })],
    ['a part switch, another selection or a command that gives focus', () => focus.userMoved()],
  ])('stays where the user is after %s', (_name, act) => {
    const ask = focus.ask();
    act();
    expect(focus.show(ask)).toBe('unfocused');
  });

  it.each<[string, () => void]>([
    ['the key-up of the key that asked', () => key('Enter', { type: 'keyUp' })],
    ['the key that asked still held', () => key('Enter', { isAutoRepeat: true })],
    ['bare modifier keys', () => { for (const name of ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock']) key(name); }],
    ['a key in the shell\'s page, which the shell judges', () => key('q', {}, true)],
    ['the release of the click that asked', () => focus.mouseInput({ type: 'mouseUp', clickCount: 1 })],
    ['a double-click\'s second press', () => focus.mouseInput({ type: 'mouseDown', clickCount: 2 })],
    ['the pointer moving', () => focus.mouseInput({ type: 'mouseMove' })],
  ])('still goes to the open after %s', (_name, act) => {
    const ask = focus.ask();
    act();
    expect(focus.show(ask)).toBe('focused');
  });

  it('counts no input from before the ask', () => {
    key('h');
    expect(focus.show(focus.ask())).toBe('focused');
  });

  it('goes to the latest ask, whichever open shows first; an older one that shows last stays behind it', () => {
    const [first, second] = [focus.ask(), focus.ask()];
    expect(focus.show(first)).toBe('unfocused');
    expect(focus.show(second)).toBe('focused');

    const [slow, fast] = [focus.ask(), focus.ask()];
    expect(focus.show(fast)).toBe('focused');
    expect(focus.show(slow)).toBe('behind');
  });

  it('stays with a tab the user chose since the ask, whose open shows behind it; a later ask is unaffected', () => {
    const ask = focus.ask();
    focus.tabChosen();
    expect(focus.show(ask)).toBe('behind');
    expect(focus.show(focus.ask())).toBe('focused');
  });

  it('goes to every tab one action opens', () => {
    const ask = focus.ask();
    expect([focus.show(ask), focus.show(ask)]).toEqual(['focused', 'focused']);
  });

  it('survives the answer to a question the action itself asks, and not what the user did before or after it', async () => {
    const answered = (ask: FocusAsk): Promise<FocusAsk> => focus.question(async () => {
      key('Enter');
      return ask;
    });
    expect(focus.show(await answered(focus.ask()))).toBe('focused');

    const before = focus.ask();
    key('h');
    expect(focus.show(await answered(before))).toBe('unfocused');

    const after = await answered(focus.ask());
    key('h');
    expect(focus.show(after)).toBe('unfocused');
  });
});
