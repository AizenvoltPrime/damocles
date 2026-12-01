// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { defineComponent, h, nextTick, ref, watch, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { provideAttachmentGeneration, useAttachmentGeneration } from '../attachment-generation';

// A page that waits on one request id, as an endpoint test or a raw editor load does.
const Page = defineComponent({
  setup() {
    const generation = useAttachmentGeneration();
    const pending = ref<string | undefined>('req-1');
    watch(generation, () => {
      pending.value = undefined;
    });
    return () => h('span', { 'data-generation': generation.value }, pending.value ?? 'none');
  },
});

function inOverlay(generation: Ref<number>) {
  return mount(defineComponent({
    setup() {
      provideAttachmentGeneration(generation);
      return () => h(Page);
    },
  }));
}

describe('the settings attachment generation', () => {
  it("reaches a page below the overlay, which drops its pending request when main re-attaches the view", async () => {
    const generation = ref(3);
    const wrapper = inOverlay(generation);
    expect(wrapper.get('span').attributes('data-generation')).toBe('3');
    expect(wrapper.text()).toBe('req-1');
    generation.value = 4;
    await nextTick();
    expect(wrapper.get('span').attributes('data-generation')).toBe('4');
    expect(wrapper.text()).toBe('none');
  });

  it('is a constant where nothing provides it, so a VS Code page never drops a request for it', async () => {
    const wrapper = mount(Page);
    expect(wrapper.get('span').attributes('data-generation')).toBe('0');
    await nextTick();
    expect(wrapper.text()).toBe('req-1');
  });
});
