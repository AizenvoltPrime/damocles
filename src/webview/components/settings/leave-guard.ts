import { inject, onScopeDispose, provide, shallowRef, type InjectionKey } from 'vue';

/** A page's unsaved work, which the settings modal asks about before anything leaves the page. */
export interface SettingsLeaveGuard {
  /** The page's name in the question (models.json). */
  readonly name: string;
  dirty(): boolean;
  /** False while the work cannot be saved as it stands (the text has problems). */
  canSave(): boolean;
  /** Runs the page's own save; resolves whether the page is clean after it, so a refused save keeps the page. */
  save(): Promise<boolean>;
  /** Drops the unsaved work, leaving the page clean. */
  discard(): void;
}

export interface SettingsLeave {
  /** Holds `guard` until the caller's scope ends, above every guard registered before it. */
  register(guard: SettingsLeaveGuard): void;
  /**
   * Runs `go` once the pages it leaves are clean: at once when nothing is unsaved, else after the user saved or discarded each.
   * Without `leaving` it leaves every page; with it, only `from`'s page, and with `nested` the guards registered after it too.
   */
  leaveThen(go: () => void, leaving?: SettingsLeaving): void;
}

export interface SettingsLeaving {
  from: SettingsLeaveGuard;
  nested: boolean;
}

const LEAVE: InjectionKey<SettingsLeave> = Symbol('settingsLeave');

// Outside the settings modal nothing asks.
const NOT_GUARDED: SettingsLeave = { register: () => undefined, leaveThen: (go) => go() };

const CLEAN: Omit<SettingsLeaveGuard, 'name'> = { dirty: () => false, canSave: () => true, save: async () => true, discard: () => undefined };

export function provideSettingsLeave(leave: SettingsLeave): void {
  provide(LEAVE, leave);
}

/** The modal's guard holder, for work whose guard comes and goes while the component stays (`register` inside an effect scope). */
export function useSettingsLeave(): SettingsLeave {
  return inject(LEAVE, NOT_GUARDED);
}

/** Registers the page's guard while it is mounted; its own way out (Back) goes through the returned `leaveThen`. */
export function useSettingsLeaveGuard(guard: SettingsLeaveGuard): (go: () => void) => void {
  const leave = useSettingsLeave();
  leave.register(guard);
  return (go) => leave.leaveThen(go, { from: guard, nested: false });
}

/** The question's wait on a save its form sends and core acknowledges later; the form ending first ends it unsaved. */
export function useLeaveSaveWait(): { wait(): Promise<boolean>; settle(ok: boolean): void } {
  let pending: { promise: Promise<boolean>; resolve: (ok: boolean) => void } | null = null;
  const settle = (ok: boolean): void => {
    const done = pending;
    pending = null;
    done?.resolve(ok);
  };
  onScopeDispose(() => settle(false));
  return {
    wait() {
      if (!pending) {
        let resolve: (ok: boolean) => void = () => undefined;
        const promise = new Promise<boolean>((done) => (resolve = done));
        pending = { promise, resolve };
      }
      return pending.promise;
    },
    settle,
  };
}

/**
 * For a page whose forms are its children: their guards register after this one, so the returned `leaveThen` asks about
 * each of them and about nothing under the page. Call it in the page's setup, before its children mount.
 */
export function useSettingsLeaveScope(): (go: () => void) => void {
  const leave = useSettingsLeave();
  const scope: SettingsLeaveGuard = { name: '', ...CLEAN };
  leave.register(scope);
  return (go) => leave.leaveThen(go, { from: scope, nested: true });
}

/**
 * The modal's side: the guards registered, oldest first, the question `ask` raises for each one with unsaved work, and `gone`
 * once its page unmounted. `dirty` is reactive, so the desktop overlay reports it to main, which asks before it ends or
 * re-attaches the modal.
 */
export function createSettingsLeave(ask: (guard: SettingsLeaveGuard) => Promise<boolean>, gone: (guard: SettingsLeaveGuard) => void): SettingsLeave & { confirm(): Promise<boolean>; dirty(): boolean } {
  const held = shallowRef<readonly SettingsLeaveGuard[]>([]);
  let asking = false;
  const leftBy = (leaving: SettingsLeaving | undefined): readonly SettingsLeaveGuard[] => {
    if (leaving === undefined) return held.value;
    const at = held.value.indexOf(leaving.from);
    if (at === -1) return [];
    return leaving.nested ? held.value.slice(at) : [leaving.from];
  };
  async function confirm(leaving?: SettingsLeaving): Promise<boolean> {
    const pending = leftBy(leaving).filter((guard) => guard.dirty()).reverse();
    if (pending.length === 0) return true;
    // one question at a time: a way out taken while it is up goes nowhere
    if (asking) return false;
    asking = true;
    try {
      // the innermost page first; a later page may have been saved or discarded with an earlier one
      for (const guard of pending) {
        if (guard.dirty() && !(await ask(guard))) return false;
      }
      return true;
    } finally {
      asking = false;
    }
  }
  return {
    register(next) {
      held.value = [...held.value, next];
      onScopeDispose(() => {
        held.value = held.value.filter((guard) => guard !== next);
        gone(next);
      });
    },
    leaveThen(go, leaving) {
      if (!leftBy(leaving).some((guard) => guard.dirty())) {
        go();
        return;
      }
      void confirm(leaving).then((ok) => {
        if (ok) go();
      });
    },
    confirm: () => confirm(),
    dirty: () => held.value.some((guard) => guard.dirty()),
  };
}
