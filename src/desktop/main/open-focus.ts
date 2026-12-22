import type { Input, MouseInputEvent } from 'electron';
import { isModifierKey } from '../preload/modifier-keys';

/** The user's ask for an open's keyboard focus, made at the start of the action, before its first await. */
export interface FocusAsk {
  readonly serial: number;
}

/** Whether an open's tab takes focus; true asks now, so an action that reads before it opens passes the ask it made first. */
export type TabFocus = boolean | FocusAsk;

/**
 * Whether an open the user asked for still takes keyboard focus once what it shows is read (VS Code's shouldRestoreFocus,
 * editorPanes.ts): only the latest ask, and not once the user moved on. docs/invariants.md "Keyboard focus moves only for the
 * user".
 */
export class OpenFocus {
  private serial = 0;
  // the ask whose open may take focus; undefined once the user moved on
  private latest: FocusAsk | undefined;
  private shown = 0;
  // tells the shell of the ask: only its page sees whether a key pressed in it moves focus or types anywhere (editor-store.ts)
  private readonly asked: (ask: FocusAsk) => void;

  constructor(asked: (ask: FocusAsk) => void) {
    this.asked = asked;
  }

  ask(): FocusAsk {
    const ask = { serial: ++this.serial };
    this.latest = ask;
    this.asked(ask);
    return ask;
  }

  /** How the ask's tab shows now; behind: the tab of a later ask or choice shows already, which would lose focus with the active tab. */
  show(ask: FocusAsk): 'focused' | 'unfocused' | 'behind' {
    if (ask.serial < this.shown) return 'behind';
    this.shown = ask.serial;
    return ask === this.latest ? 'focused' : 'unfocused';
  }

  /** A question the action itself asks: answering it is part of the action. */
  async question<T>(answered: () => Promise<T>): Promise<T> {
    const waiting = this.latest;
    const answer = await answered();
    this.latest ??= waiting;
    return answer;
  }

  /** The user, or a command of theirs, put focus or typing elsewhere. */
  userMoved(): void {
    this.latest = undefined;
  }

  /** The user chose a tab: an open asked for earlier shows behind it, since its activation would take the tab's keys. */
  tabChosen(): void {
    this.userMoved();
    this.shown = ++this.serial;
  }

  /** A key main observed in a page of the app; the shell judges its own page's. A held key is the press before the ask. */
  keyInput(input: Pick<Input, 'type' | 'key' | 'isAutoRepeat'>, inShell: boolean): void {
    if (!inShell && input.type === 'keyDown' && !input.isAutoRepeat && !isModifierKey(input.key)) this.userMoved();
  }

  /** A button main observed in a page of the app; a double-click's second press belongs to the click that asked. */
  mouseInput(mouse: Pick<MouseInputEvent, 'type' | 'clickCount'>): void {
    if (mouse.type === 'mouseDown' && (mouse.clickCount ?? 1) < 2) this.userMoved();
  }
}
