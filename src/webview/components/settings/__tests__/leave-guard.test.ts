import { describe, expect, it, vi } from 'vitest';
import { effectScope, type EffectScope } from 'vue';
import { createSettingsLeave, type SettingsLeaveGuard } from '../leave-guard';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function guard(name: string, dirty = true): SettingsLeaveGuard & { isDirty: boolean } {
  const made = {
    name,
    isDirty: dirty,
    dirty: () => made.isDirty,
    canSave: () => true,
    save: async () => true,
    discard: () => (made.isDirty = false),
  };
  return made;
}

/** The modal's holder with an `ask` the test answers, one question at a time. */
function holder() {
  const asked: { guard: SettingsLeaveGuard; answer: (ok: boolean) => void }[] = [];
  const gone = vi.fn();
  const leave = createSettingsLeave((shown) => new Promise<boolean>((resolve) => asked.push({ guard: shown, answer: resolve })), gone);
  const register = (shown: SettingsLeaveGuard): EffectScope => {
    const scope = effectScope(true);
    scope.run(() => leave.register(shown));
    return scope;
  };
  return { leave, asked, gone, register };
}

describe('createSettingsLeave', () => {
  it("keeps guarding an outer page's work after a page nested in it ends", async () => {
    const { leave, asked, register } = holder();
    register(guard('route'));
    const nested = register(guard('extra', false));
    nested.stop();
    expect(leave.dirty()).toBe(true);
    const go = vi.fn();
    leave.leaveThen(go);
    await flush();
    expect(asked.map((entry) => entry.guard.name)).toEqual(['route']);
    expect(go).not.toHaveBeenCalled();
  });

  it('asks about each page with unsaved work, the newest first, and leaves once every one is answered', async () => {
    const { leave, asked, register } = holder();
    register(guard('route'));
    register(guard('clean', false));
    register(guard('extra'));
    const go = vi.fn();
    leave.leaveThen(go);
    await flush();
    expect(asked.map((entry) => entry.guard.name)).toEqual(['extra']);
    asked[0]!.answer(true);
    await flush();
    expect(asked.map((entry) => entry.guard.name)).toEqual(['extra', 'route']);
    expect(go).not.toHaveBeenCalled();
    asked[1]!.answer(true);
    await flush();
    expect(go).toHaveBeenCalledOnce();
  });

  it('stays when any answer keeps the page, asking about no page under it', async () => {
    const { leave, asked, register } = holder();
    register(guard('route'));
    register(guard('extra'));
    await expect(Promise.all([leave.confirm(), flush().then(() => asked[0]!.answer(false))])).resolves.toEqual([false, undefined]);
    expect(asked.map((entry) => entry.guard.name)).toEqual(['extra']);
  });

  it("asks about only its own page on that page's own way out", async () => {
    const { leave, asked, register } = holder();
    register(guard('route'));
    const extra = guard('extra', false);
    register(extra);
    register(guard('kept draft'));
    const go = vi.fn();
    leave.leaveThen(go, { from: extra, nested: false });
    expect(go).toHaveBeenCalledOnce();
    expect(asked).toHaveLength(0);

    extra.isDirty = true;
    leave.leaveThen(go, { from: extra, nested: false });
    await flush();
    expect(asked.map((entry) => entry.guard.name)).toEqual(['extra']);
    asked[0]!.answer(true);
    await flush();
    expect(go).toHaveBeenCalledTimes(2);
  });

  it('asks about the pages nested in a page on its way out, and about none under it', async () => {
    const { leave, asked, register } = holder();
    register(guard('outer'));
    const page = guard('page', false);
    register(page);
    register(guard('selection'));
    register(guard('route', false));
    const go = vi.fn();
    leave.leaveThen(go, { from: page, nested: true });
    await flush();
    expect(asked.map((entry) => entry.guard.name)).toEqual(['selection']);
    asked[0]!.answer(true);
    await flush();
    expect(go).toHaveBeenCalledOnce();
  });

  it('guards each page of a sequence alone, and tells the modal as each one ends', () => {
    const { leave, gone, register } = holder();
    const first = guard('first');
    register(first).stop();
    expect(gone).toHaveBeenCalledWith(first);
    expect(leave.dirty()).toBe(false);
    const second = guard('second');
    const scope = register(second);
    expect(leave.dirty()).toBe(true);
    scope.stop();
    expect(gone).toHaveBeenLastCalledWith(second);
    expect(leave.dirty()).toBe(false);
  });

  it('asks one question at a time: a way out taken while one is up goes nowhere', async () => {
    const { leave, asked, register } = holder();
    register(guard('extra'));
    const first = leave.confirm();
    await expect(leave.confirm()).resolves.toBe(false);
    await flush();
    expect(asked).toHaveLength(1);
    asked[0]!.answer(true);
    await expect(first).resolves.toBe(true);
  });
});
