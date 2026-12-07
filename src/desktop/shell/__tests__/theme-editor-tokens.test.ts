// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { BUILTIN_THEME } from '@shared/themes/builtin';
import { checkPalette } from '@shared/themes/contrast';
import { deriveLook } from '@shared/themes/derive';
import { OVERRIDABLE_TOKENS, type TokenName } from '@shared/themes/tokens';
import TokenTable from '../overlay/theme-editor/TokenTable.vue';
import { paletteFailures, TOKEN_GROUPS } from '../overlay/theme-editor/colors';
import { shellI18n } from '../i18n';

// The theme editor's Advanced table: every token with its override, and what an override breaks, listed and never blocked.
const DARK = BUILTIN_THEME.looks.dark!.colors;

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  shellI18n.global.locale.value = 'en';
});

function table(overrides: Partial<Record<TokenName, string>> = {}): VueWrapper {
  const derived = deriveLook(DARK, 'dark');
  const shown = deriveLook(DARK, 'dark', overrides);
  const failures = paletteFailures(checkPalette(shown, 'dark'), overrides, [], 'dark').overrides;
  const wrapper = mount(TokenTable, { props: { derived, shown, overrides, failures, kind: 'dark', readOnly: false }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}
const field = (wrapper: VueWrapper, token: string) => wrapper.get<HTMLInputElement>(`#theme-token-d-${token}`);
async function type(wrapper: VueWrapper, token: string, value: string): Promise<void> {
  const input = field(wrapper, token);
  input.element.value = value;
  await input.trigger('input');
  await input.trigger('change');
}

describe('the theme editor\'s token table', () => {
  it('lists an override that fails contrast under the overridden text', async () => {
    const wrapper = table({ '--d-muted': '#30363d' });
    await flushPromises();
    const note = wrapper.get('#theme-token-d-muted-warning');
    expect(note.text()).toMatch(/^Override kept\. --d-muted on --d-\w+ is [\d.]+:1, needs 4\.5:1\.$/);
    expect(field(wrapper, 'muted').attributes('aria-describedby')).toBe('theme-token-d-muted-warning');
  });

  it('lists it under an overridden surface too, which fails the text drawn on it', async () => {
    const wrapper = table({ '--d-bg': '#ffffff' });
    await flushPromises();
    const note = wrapper.get('#theme-token-d-bg-warning');
    expect(note.text()).toMatch(/^Override kept\. --d-[\w-]+ on --d-bg is [\d.]+:1, needs 4\.5:1\.$/);
    expect(field(wrapper, 'bg').attributes('aria-describedby')).toBe('theme-token-d-bg-warning');
    // text that is not overridden gets no row of its own
    expect(wrapper.find('#theme-token-d-text-warning').exists()).toBe(false);
  });

  it('says that a translucent color where an opaque one is needed turns the Damocles colors on for trusted screens', async () => {
    const wrapper = table({ '--d-card': '#15203080' });
    await flushPromises();
    expect(wrapper.get('#theme-token-d-card-warning').text()).toBe('Override kept. --d-card must be a color with no transparency; while it has some, menus, dialogs and Settings keep the Damocles colors.');
  });

  it('says that a value which is no color was not taken, marks the field, and puts its stored value back when it is left', async () => {
    const wrapper = table({ '--d-muted': '#9aa4b2' });
    await flushPromises();
    await type(wrapper, 'muted', 'zzz');
    expect(wrapper.emitted('set')).toBeUndefined();
    const input = field(wrapper, 'muted');
    expect(input.attributes('aria-invalid')).toBe('true');
    expect(input.attributes('aria-describedby')).toBe('theme-token-d-muted-invalid');
    expect(wrapper.get('#theme-token-d-muted-invalid').text()).toBe('Not changed: a color is written #rrggbb or #rrggbbaa.');
    expect(input.element.value).toBe('zzz');
    await input.trigger('blur');
    expect(input.element.value).toBe('#9aa4b2');
    // typing again ends the message
    input.element.value = '#';
    await input.trigger('input');
    expect(wrapper.find('#theme-token-d-muted-invalid').exists()).toBe(false);
    expect(input.attributes('aria-invalid')).toBeUndefined();

    await type(wrapper, 'shadow', 'big');
    expect(wrapper.get('#theme-token-d-shadow-invalid').text()).toBe('Not changed: a shadow is two to four px lengths and a #rrggbb or #rrggbbaa color.');
  });

  it('shows a status token without its own override as the token it follows, that token\'s override included', async () => {
    const wrapper = table({ '--d-muted': '#abcdef', '--d-status-value': '#fafafa' });
    await flushPromises();
    expect(field(wrapper, 'status-text').attributes('placeholder')).toBe('#abcdef');
    expect(field(wrapper, 'status-cache').attributes('placeholder')).toBe(deriveLook(DARK, 'dark')['--d-info']);
    // an overridden one names what it shows once its override goes
    expect(field(wrapper, 'status-value').element.closest('tr')!.textContent).toContain(`derived ${deriveLook(DARK, 'dark')['--d-text']}`);
  });

  it('lists the run status and thinking tokens under their own groups, each following its token', async () => {
    const wrapper = table({ '--d-faint': '#909090' });
    await flushPromises();
    const groups = wrapper.findAll('th[scope="colgroup"]').map((heading) => heading.text());
    expect(groups).toEqual(expect.arrayContaining(['Run status above the status strip', 'Thinking blocks']));
    expect(field(wrapper, 'run-hint').attributes('placeholder')).toBe('#909090');
    expect(field(wrapper, 'thinking-time').attributes('placeholder')).toBe('#909090');
    expect(field(wrapper, 'thinking-label').attributes('placeholder')).toBe(deriveLook(DARK, 'dark')['--d-muted']);
  });

  it('lists the panel backgrounds and headers under their own groups, each following its surface', async () => {
    const wrapper = table({ '--d-bg': '#101820', '--d-pane-editor': '#1a1024' });
    await flushPromises();
    const groups = wrapper.findAll('th[scope="colgroup"]').map((heading) => heading.text());
    expect(groups.slice(0, 3)).toEqual(['Surfaces', 'Panel backgrounds', 'Panel headers and toolbars']);
    const panel = deriveLook(DARK, 'dark')['--d-panel']!;
    expect(field(wrapper, 'pane-chat').attributes('placeholder')).toBe('#101820');
    expect(field(wrapper, 'pane-sidebar').attributes('placeholder')).toBe(panel);
    expect(field(wrapper, 'pane-terminal-header').attributes('placeholder')).toBe(panel);
    expect(field(wrapper, 'pane-editor').element.value).toBe('#1a1024');
    expect(field(wrapper, 'pane-editor').element.closest('tr')!.textContent).toContain('derived #101820');
  });

  it('lists every token a look may override in exactly one group', () => {
    expect(TOKEN_GROUPS.flatMap(([, tokens]) => tokens).sort()).toEqual([...OVERRIDABLE_TOKENS].sort());
  });

  it('names what an overridden pane would derive opaque when its source is set translucent, as deriveLook gives it', async () => {
    const wrapper = table({ '--d-bg': '#10182080', '--d-pane-chat': '#1a1024' });
    await flushPromises();
    const row = field(wrapper, 'pane-chat').element.closest('tr')!.textContent!;
    expect(row).toContain('derived #101820');
    expect(row).not.toContain('#10182080');
  });

  it('says that a translucent panel background turns the Damocles colors on for trusted screens', async () => {
    const wrapper = table({ '--d-pane-sidebar': '#15203080' });
    await flushPromises();
    expect(wrapper.get('#theme-token-d-pane-sidebar-warning').text()).toBe('Override kept. --d-pane-sidebar must be a color with no transparency; while it has some, menus, dialogs and Settings keep the Damocles colors.');
  });

  it('takes a color typed with or without its #, and an emptied field as no override', async () => {
    const wrapper = table({ '--d-muted': '#9aa4b2' });
    await flushPromises();
    await type(wrapper, 'faint', 'A1B2C3');
    await type(wrapper, 'muted', '');
    expect(wrapper.emitted('set')).toEqual([['--d-faint', '#a1b2c3'], ['--d-muted', undefined]]);
  });
});
