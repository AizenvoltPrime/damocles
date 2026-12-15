// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import SettingSlider from '../controls/SettingSlider.vue';

const mounted: VueWrapper[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  document.body.innerHTML = '';
});

function mountSlider(live = true) {
  const wrapper = mount(SettingSlider, { props: { modelValue: 5, min: 0, max: 10, label: 'Size', live }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

async function input(wrapper: VueWrapper, value: number): Promise<void> {
  const range = wrapper.get<HTMLInputElement>('input');
  range.element.value = String(value);
  await range.trigger('input');
}

const shown = (wrapper: VueWrapper) => ({ value: wrapper.get<HTMLInputElement>('input').element.value, text: wrapper.get('input').attributes('aria-valuetext') });

describe('SettingSlider, a value set from outside', () => {
  it('follows a new value after a drag that ended on its start value, which sends no change event', async () => {
    const wrapper = mountSlider();
    await wrapper.get('input').trigger('pointerdown', { pointerId: 1 });
    await input(wrapper, 6);
    await wrapper.setProps({ modelValue: 6 });
    await input(wrapper, 5);
    await wrapper.setProps({ modelValue: 5 });
    await wrapper.get('input').trigger('pointerup', { pointerId: 1 });

    await wrapper.setProps({ modelValue: 9 });
    expect(shown(wrapper)).toEqual({ value: '9', text: '9' });
  });

  it('keeps the thumb where the pointer holds it, and follows again once the pointer is lost', async () => {
    const wrapper = mountSlider();
    await wrapper.get('input').trigger('pointerdown', { pointerId: 1 });
    await input(wrapper, 7);
    await wrapper.setProps({ modelValue: 2 });
    expect(shown(wrapper)).toEqual({ value: '7', text: '7' });

    await wrapper.get('input').trigger('lostpointercapture', { pointerId: 1 });
    await wrapper.setProps({ modelValue: 3 });
    expect(shown(wrapper)).toEqual({ value: '3', text: '3' });
  });

  it('emits a keyboard step and follows a later value', async () => {
    const wrapper = mountSlider(false);
    await input(wrapper, 6);
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    await wrapper.get('input').trigger('change');
    expect(wrapper.emitted('update:modelValue')).toEqual([[6]]);

    await wrapper.setProps({ modelValue: 1 });
    expect(shown(wrapper)).toEqual({ value: '1', text: '1' });
  });
});
