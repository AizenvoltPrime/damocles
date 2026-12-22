import { describe, it, expect, beforeEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useFormStore } from '../useFormStore';
import type { PendingFormInfo } from '../../../shared/types/forms';

const info = (id: string): PendingFormInfo => ({
  toolUseId: id,
  form: { fields: [{ id: 'a', label: 'A', type: 'text', selector: '#a' }] },
});
const ids = (): string[] => useFormStore().pendingForms.map((pending) => pending.toolUseId);

describe('useFormStore', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('holds every open form in the order they came, until each is answered', () => {
    const s = useFormStore();
    for (const id of ['t1', 't2', 't3']) s.setForm(info(id));
    expect(ids()).toEqual(['t1', 't2', 't3']);

    s.removeForm('t1');
    expect(ids()).toEqual(['t2', 't3']);
    s.removeForm('t3');
    s.removeForm('t2');
    expect(ids()).toEqual([]);
  });

  it('ignores a form whose id it already holds, which core posts again when the webview reports ready', () => {
    const s = useFormStore();
    s.setForm(info('t1'));
    s.setForm(info('t2'));
    s.setForm(info('t1'));
    s.setForm(info('t2'));

    expect(ids()).toEqual(['t1', 't2']);
  });

  it('forgets every form on reset', () => {
    const s = useFormStore();
    s.setForm(info('t1'));
    s.setForm(info('t2'));
    s.$reset();
    expect(ids()).toEqual([]);
  });
});
