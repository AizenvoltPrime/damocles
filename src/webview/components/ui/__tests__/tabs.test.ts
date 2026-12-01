// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

enableAutoUnmount(afterEach);

// Every Tabs user (settings scope tabs, the theme gallery, the CSS section, the theme editor, context injection) takes this.
const Host = defineComponent({
  props: { loop: { type: Boolean, default: undefined } },
  setup: (props) => () =>
    h(Tabs, { defaultValue: 'a' }, () =>
      h(TabsList, props.loop === undefined ? {} : { loop: props.loop }, () => ['a', 'b', 'c'].map((value) => h(TabsTrigger, { value, key: value }, () => value.toUpperCase())))),
});

const tabs = (): HTMLElement[] => [...document.body.querySelectorAll<HTMLElement>('[role="tab"]')];

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function arrowRightFromLast(): Promise<void> {
  // reka registers each tab in its collection after mount
  await flush();
  const last = tabs().at(-1)!;
  last.focus();
  last.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  await flush();
}

describe('TabsList', () => {
  it('wraps from the last tab to the first on ArrowRight, as WAI-ARIA tabs do', async () => {
    mount(Host, { attachTo: document.body });
    await arrowRightFromLast();
    expect(document.activeElement).toBe(tabs()[0]);
  });

  it('stops at the last tab when a caller turns looping off', async () => {
    mount(Host, { attachTo: document.body, props: { loop: false } });
    await arrowRightFromLast();
    expect(document.activeElement).toBe(tabs().at(-1));
  });
});
