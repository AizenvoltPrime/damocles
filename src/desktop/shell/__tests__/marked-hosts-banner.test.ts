// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import MarkedHostsBanner from '../components/MarkedHostsBanner.vue';
import { shellI18n } from '../i18n';
import { installVisibilityObserver } from '../../../webview/__tests__/visibility-observer';

const mounted: VueWrapper[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
  installVisibilityObserver();
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
});

const hostsOf = (...names: string[]) => names.map((name, index) => ({ hostId: `h${index + 1}`, name }));

function banner(hosts: ReturnType<typeof hostsOf>): VueWrapper {
  const wrapper = mount(MarkedHostsBanner, { props: { hosts }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

describe('the marked-hosts banner (S18)', () => {
  it('is a trusted region named by its count, listing up to three hosts and then how many more', () => {
    const root = banner(hostsOf('build-01', 'build-02', 'gpu-01', 'mac-mini')).get('[data-testid="marked-hosts-banner"]');
    expect(root.attributes('role')).toBe('region');
    expect(root.attributes('data-trusted')).toBeDefined();
    expect(root.get(`#${root.attributes('aria-labelledby')}`).text()).toBe('4 hosts still trust keys Damocles no longer has.');
    expect(root.get('[data-testid="marked-hosts-names"]').text()).toBe('Anyone with a copy of those keys can sign in there: build-01, build-02, gpu-01, and 1 more.');
    // each name stays whole at a line's end, where its hyphen would otherwise break it
    expect(root.findAll('[data-testid="marked-hosts-names"] .inline-block').map((name) => name.text())).toEqual(['build-01', 'build-02', 'gpu-01', '1 more']);
    expect(root.get('[data-testid="marked-hosts-replace"]').text()).toBe('Replace the keys on 4 hosts');
    expect(banner(hostsOf('build-01', 'build-02')).get('[data-testid="marked-hosts-names"]').text()).toBe('Anyone with a copy of those keys can sign in there: build-01 and build-02.');
    const one = banner(hostsOf('build-01'));
    expect(one.get('#marked-hosts-title').text()).toBe('1 host still trusts a key Damocles no longer has.');
    expect(one.get('[data-testid="marked-hosts-replace"]').text()).toBe('Replace the key on 1 host');
  });

  it('shows nothing with no marked host', () => {
    expect(banner([]).find('[data-testid="marked-hosts-banner"]').exists()).toBe(false);
  });

  it('asks for the batch on every marked host, and Not now asks the page to hide it', async () => {
    const w = banner(hostsOf('build-01', 'build-02', 'gpu-01', 'mac-mini'));
    await w.get('[data-testid="marked-hosts-replace"]').trigger('click');
    // main collects the marked hosts itself
    expect(w.emitted('replace')).toEqual([[]]);
    await w.get('[data-testid="marked-hosts-not-now"]').trigger('click');
    expect(w.emitted('notNow')).toHaveLength(1);
  });

  it('reads in Greek', () => {
    shellI18n.global.locale.value = 'el';
    const w = banner(hostsOf('build-01', 'build-02'));
    expect(w.get('#marked-hosts-title').text()).toBe('2 υπολογιστές εμπιστεύονται ακόμη κλειδιά που το Damocles δεν έχει πια.');
    expect(w.get('[data-testid="marked-hosts-not-now"]').text()).toBe('Όχι τώρα');
  });
});
