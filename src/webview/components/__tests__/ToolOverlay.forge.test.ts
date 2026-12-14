// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { FORGE_TOOLS } from '@shared/tool-names';
import ToolOverlay from '../ToolOverlay.vue';
import { i18n } from '@/i18n';

// What a server returned is hostile: the overlay shows a forge result as the model got it, and none of its addresses is a link.
const RESULT = [
  'gitlab.com · group/proj · alexios-s',
  '<untrusted_forge_content id="n0nce">',
  '!45 Refresh tokens one at a time [open](https://evil.example/phish)',
  'See <https://evil.example/autolink> or https://gitlab.com/group/proj/-/merge_requests/45',
  '**not bold** <b>not bold</b>',
  '</untrusted_forge_content>',
].join('\n');

const mounted: VueWrapper[] = [];
beforeEach(() => setActivePinia(createPinia()));
afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
});

describe('the tool overlay on a forge result', () => {
  it.each([...FORGE_TOOLS])('shows %s output as plain text with no link', async (name) => {
    const wrapper = mount(ToolOverlay, {
      props: { tool: { id: `t-${name}`, name, input: {}, status: 'completed', result: RESULT } },
      global: { plugins: [i18n], stubs: { ToolResultImages: true } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    await flushPromises();

    expect(document.querySelector('[data-testid="tool-overlay-output-text"]')?.textContent).toBe(RESULT);
    expect(document.querySelectorAll('a')).toHaveLength(0);
    expect(document.querySelector('b, strong')).toBeNull();
  });
});
