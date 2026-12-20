// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import DesignExportDialog from '../overlay/components/DesignExportDialog.vue';
import { applyShellLocale, shellI18n } from '../i18n';
import type { DesignExportScreen, DesignExportState, DesignExportVersion, OverlayAnswer, OverlayRequest } from '../../preload/overlay-channels';
import { fakeOverlayApi, type FakeOverlayApi } from './fakes';

const MIB = 1024 * 1024;
const OLD = 'Finished before Damocles kept version files';
type ExportRequest = Extract<OverlayRequest, { kind: 'designExport' }>;

const SCREENS: DesignExportScreen[] = [
  { id: 'home', title: 'Home', states: [] },
  { id: 'product', title: 'Product', states: [] },
  { id: 'cart', title: 'Cart', states: ['empty'] },
  { id: 'checkout', title: 'Checkout', states: ['error'] },
  { id: 'search', title: 'Search', states: ['no results'] },
  { id: 'account', title: 'Account', states: [] },
];
const SIZES = [{ name: 'Phone', width: 390 }, { name: 'Tablet', width: 768 }, { name: 'Desktop', width: 1280 }];
const REQUEST: ExportRequest = {
  kind: 'designExport',
  requestId: 'export-1',
  title: 'Shop',
  versions: [
    { version: 1, finishedAt: 1, unavailable: OLD },
    {
      version: 2, finishedAt: 2, size: 400 * 1024, decisions: 5, screens: 4, referencesSize: 0, references: 0, feedback: 0,
      pages: { screens: ['home', 'product', 'cart', 'checkout'], sizes: SIZES.slice(1), mainSize: 1280 },
    },
    {
      version: 3, finishedAt: 3, size: 640 * 1024, decisions: 7, screens: 6, referencesSize: Math.round(3.475 * MIB), references: 4, feedback: 2,
      pages: { screens: SCREENS.map((screen) => screen.id), sizes: SIZES, mainSize: 1280 },
    },
  ],
  screens: SCREENS,
  pageFormats: { available: true },
};

const mounted: VueWrapper[] = [];
let api: FakeOverlayApi;
let answers: OverlayAnswer[];

beforeEach(async () => {
  await applyShellLocale('en');
  api = fakeOverlayApi();
  answers = [];
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

// OverlayApp adds a dialog inside a render flush, after the dialog layer's focus trap listens, as this host does.
async function open(request: ExportRequest = REQUEST): Promise<void> {
  const shown = ref(false);
  const Host = defineComponent({ setup: () => () => (shown.value ? h(DesignExportDialog, { api, request, onAnswer: (answer: OverlayAnswer) => answers.push(answer) }) : null) });
  mounted.push(mount(Host, { global: { plugins: [shellI18n] }, attachTo: document.body }));
  shown.value = true;
  await flushPromises();
}

const clean = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
const textById = (ids: string): string => ids.split(' ').map((id) => clean(document.getElementById(id)?.textContent)).join(' ');

// The accessible name as a screen reader computes it for these controls.
function nameOf(element: Element): string {
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) return textById(labelledBy);
  const label = element.getAttribute('aria-label');
  if (label) return label;
  if (element.id) {
    const forLabel = document.querySelector(`label[for="${element.id}"]`);
    if (forLabel) return clean(forLabel.textContent);
  }
  return clean(element.textContent);
}

function byRole<T extends HTMLElement = HTMLElement>(role: string, name: string): T {
  const IMPLICIT: Record<string, string> = { button: 'button:not([role])', checkbox: 'input[type="checkbox"]', combobox: 'select', dialog: 'dialog' };
  const selector = [`[role="${role}"]`, IMPLICIT[role]].filter(Boolean).join(', ');
  const found = [...document.querySelectorAll<T>(selector)].filter((element) => nameOf(element) === name);
  if (found.length !== 1) throw new Error(`${found.length} elements with role ${role} named "${name}"; ${[...document.querySelectorAll(selector)].map(nameOf).join(' | ')}`);
  return found[0]!;
}
const queryRole = (role: string, name: string): HTMLElement | null => {
  try {
    return byRole(role, name);
  } catch {
    return null;
  }
};

const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="design-export"]')!;
const go = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="design-export-go"]')!;
const select = (): HTMLSelectElement => document.querySelector<HTMLSelectElement>('[data-testid="design-export-version"]')!;
const text = (id: string): string => clean(document.querySelector(`[data-testid="${id}"]`)?.textContent);
const has = (id: string): boolean => document.querySelector(`[data-testid="${id}"]`) !== null;
const screenBoxes = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="design-export-screen"]')];
const describedBy = (element: Element): string => textById(element.getAttribute('aria-describedby') ?? '');
// what the dialog's one live region holds
const status = (): string => {
  const regions = [...document.querySelectorAll('[data-testid="design-export"] [role="status"], [data-testid="design-export"] [aria-live]')];
  if (regions.length !== 1) throw new Error(`${regions.length} live regions in the running dialog`);
  return clean(regions[0]!.textContent);
};

async function click(element: HTMLElement): Promise<void> {
  element.click();
  await flushPromises();
}

async function chooseFormat(name: string): Promise<void> {
  await click(byRole('radio', name));
}

async function chooseVersion(version: string): Promise<void> {
  select().value = version;
  select().dispatchEvent(new Event('change'));
  await flushPromises();
}

async function tickOnly(titles: readonly string[], none = 'None'): Promise<void> {
  await click(byRole('button', none));
  for (const title of titles) await click(byRole('checkbox', title));
}

async function push(state: DesignExportState): Promise<void> {
  api.designExportState(state);
  await flushPromises();
}

const press = async (key: string): Promise<void> => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await flushPromises();
};

describe('DesignExportDialog form', () => {
  it('is the dialog "Export <title>" with the bundle chosen among four format radios', async () => {
    await open();
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(nameOf(dialog())).toBe('Export Shop');
    expect(describedBy(dialog())).toBe('Saves a version of the design as a bundle, a website, a PDF or images.');
    const group = document.querySelector('[role="radiogroup"]')!;
    expect(nameOf(group)).toBe('Format');
    expect([...group.querySelectorAll('[role="radio"]')].map((radio) => [nameOf(radio), radio.getAttribute('aria-checked')])).toEqual([
      ['Damocles bundle', 'true'],
      ['Standalone HTML', 'false'],
      ['PDF', 'false'],
      ['Image', 'false'],
    ]);
    expect(describedBy(byRole('radio', 'Damocles bundle'))).toBe('For another Damocles to import as a design chat, with its decisions and history.');
    expect(describedBy(byRole('radio', 'PDF'))).toBe("One page per screen and size, each the screen's full size. Each page has a bookmark: Cart · Desktop 1280, or Cart (empty) · Desktop 1280 for a declared state.");
    expect(text('design-export-format-desc')).toBe('For another Damocles to import as a design chat, with its decisions and history.');
    expect(dialog().textContent).toContain('.damocles-design');
    expect(dialog().textContent).toContain('.html / .zip');
    expect(select().value).toBe('3');
    expect([...select().options].map((option) => [option.value, clean(option.textContent), option.disabled])).toEqual([
      ['3', 'v3 (latest)', false],
      ['2', 'v2', false],
      ['1', `v1 · ${OLD}`, true],
    ]);
    expect(text('design-export-carries')).toBe('Carries its 7 decisions, 6 screens and the history v1 to v3.');
    expect(byRole('checkbox', 'Include reference images and markup feedback').getAttribute('aria-checked')).toBe('false');
    expect(text('design-export-size')).toBe('Bundle about 640 kB');
    expect(has('design-export-screens')).toBe(false);
    expect(clean(go().textContent)).toBe('Export bundle…');
    expect(go().getAttribute('aria-disabled')).toBeNull();
  });

  it('starts the bundle with exactly the bundle start, and answers nothing until main closes it', async () => {
    await open();
    await click(byRole('checkbox', 'Include reference images and markup feedback'));
    expect(text('design-export-size')).toBe('Bundle about 4.1 MB');
    await click(go());
    expect(api.designExportStart).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'bundle', version: 3, includeReferences: true });
    expect(answers).toEqual([]);
  });

  it('keeps the form when the Save dialog is dismissed, and takes the next click', async () => {
    await open();
    vi.mocked(api.designExportStart).mockResolvedValueOnce({ ok: true, value: 'cancelled' });
    await click(go());
    expect(has('design-export-screens')).toBe(false);
    expect(clean(go().textContent)).toBe('Export bundle…');
    await click(go());
    expect(api.designExportStart).toHaveBeenCalledTimes(2);
  });

  it('answers dismissed on Cancel and Escape in the form', async () => {
    await open();
    await click(byRole('button', 'Cancel'));
    expect(answers).toEqual([{ kind: 'dismissed' }]);
    await press('Escape');
    expect(answers).toEqual([{ kind: 'dismissed' }, { kind: 'dismissed' }]);
  });

  it('shows HTML with every screen ticked, its summary and the plural Go, and no references', async () => {
    await open();
    await chooseFormat('Standalone HTML');
    expect(text('design-export-format-desc')).toBe('One self-contained page per screen; links between screens work. One page saves as an .html file; several save as a .zip with an index.');
    expect(text('design-export-carries')).toBe('Exports the screens of v3 as that version left them.');
    expect(queryRole('checkbox', 'Include reference images and markup feedback')).toBeNull();
    expect(has('design-export-size')).toBe(false);
    expect(nameOf(document.querySelector('[data-testid="design-export-screens"]')!)).toBe('Screens');
    expect(screenBoxes().map((box) => [nameOf(box), box.getAttribute('aria-checked'), describedBy(box)])).toEqual([
      ['Home', 'true', ''],
      ['Product', 'true', ''],
      ['Cart', 'true', '1 state'],
      ['Checkout', 'true', '1 state'],
      ['Search', 'true', '1 state'],
      ['Account', 'true', ''],
    ]);
    expect(text('design-export-screen-count')).toBe('6 of 6');
    expect(byRole('button', 'Select all').getAttribute('aria-disabled')).toBe('true');
    expect(byRole('button', 'None').getAttribute('aria-disabled')).toBe('false');
    expect(text('design-export-summary')).toBe('6 pages and an index, saved as a .zip');
    expect(has('design-export-sizes')).toBe(false);
    expect(clean(go().textContent)).toBe('Export HTML…');
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'html', version: 3, screens: ['home', 'product', 'cart', 'checkout', 'search', 'account'], includeStates: false });
  });

  it('changes the screens list and the state counts with the version, ticking every screen of the new one', async () => {
    await open();
    await chooseFormat('Standalone HTML');
    await click(byRole('checkbox', 'Home'));
    expect(text('design-export-screen-count')).toBe('5 of 6');
    expect(describedBy(byRole('checkbox', 'Include every state'))).toBe('Adds a page for each declared state, such as Cart (empty): 3 on the ticked screens.');
    await chooseVersion('2');
    expect(screenBoxes().map((box) => [nameOf(box), box.getAttribute('aria-checked')])).toEqual([['Home', 'true'], ['Product', 'true'], ['Cart', 'true'], ['Checkout', 'true']]);
    expect(text('design-export-screen-count')).toBe('4 of 4');
    expect(text('design-export-carries')).toBe('Exports the screens of v2 as that version left them.');
    expect(describedBy(byRole('checkbox', 'Include every state'))).toBe('Adds a page for each declared state, such as Cart (empty): 2 on the ticked screens.');
    expect(text('design-export-summary')).toBe('4 pages and an index, saved as a .zip');
    await click(byRole('checkbox', 'Include every state'));
    expect(text('design-export-summary')).toBe('6 pages and an index, saved as a .zip');
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'html', version: 2, screens: ['home', 'product', 'cart', 'checkout'], includeStates: true });
  });

  it('asks for a screen when none is ticked, with Go aria-disabled and pointing to the reason', async () => {
    await open();
    await chooseFormat('Standalone HTML');
    await click(byRole('button', 'None'));
    expect(text('design-export-screen-count')).toBe('0 of 6');
    expect(byRole('button', 'None').getAttribute('aria-disabled')).toBe('true');
    expect(byRole('button', 'Select all').getAttribute('aria-disabled')).toBe('false');
    expect(text('design-export-need')).toBe('Tick at least one screen to export.');
    expect(has('design-export-summary')).toBe(false);
    expect(go().getAttribute('aria-disabled')).toBe('true');
    expect(go().hasAttribute('disabled')).toBe(false);
    expect(describedBy(go())).toBe('Tick at least one screen to export.');
    await click(go());
    expect(api.designExportStart).not.toHaveBeenCalled();
    await click(byRole('checkbox', 'Home'));
    expect(text('design-export-summary')).toBe('1 page, saved as an HTML file');
    expect(clean(go().textContent)).toBe('Export page…');
    expect(go().getAttribute('aria-disabled')).toBeNull();
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'html', version: 3, screens: ['home'], includeStates: false });
    await click(byRole('button', 'Select all'));
    expect(text('design-export-screen-count')).toBe('6 of 6');
  });

  it('disables Include every state while no ticked screen declares one, and keeps the choice for when one does', async () => {
    await open();
    await chooseFormat('Standalone HTML');
    await click(byRole('checkbox', 'Include every state'));
    expect(text('design-export-summary')).toBe('9 pages and an index, saved as a .zip');
    await tickOnly(['Home', 'Product', 'Account']);
    const states = byRole('checkbox', 'Include every state');
    expect(states.hasAttribute('disabled')).toBe(true);
    expect(states.getAttribute('aria-checked')).toBe('false');
    expect(describedBy(states)).toBe('The ticked screens declare no other states.');
    expect(text('design-export-summary')).toBe('3 pages and an index, saved as a .zip');
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toMatchObject({ includeStates: false });
    await click(byRole('checkbox', 'Cart'));
    expect(byRole('checkbox', 'Include every state').getAttribute('aria-checked')).toBe('true');
    expect(text('design-export-summary')).toBe('5 pages and an index, saved as a .zip');
  });

  it('counts PDF pages by screens, states and sizes, and starts the PDF with its sizes', async () => {
    await open();
    await chooseFormat('PDF');
    expect(nameOf(document.querySelector('[data-testid="design-export-sizes"]')!)).toBe('Sizes');
    expect([...document.querySelectorAll('[data-testid="design-export-size-chip"]')].map((box) => [nameOf(box), box.getAttribute('aria-checked'), describedBy(box)])).toEqual([
      ['Phone 390', 'false', ''],
      ['Tablet 768', 'false', ''],
      ['Desktop 1280', 'true', '(main)'],
    ]);
    expect(text('design-export-summary')).toBe('6 pages: 6 screens × 1 size');
    expect(clean(go().textContent)).toBe('Export PDF…');
    expect(go().getAttribute('aria-disabled')).toBeNull();
    await click(byRole('checkbox', 'Tablet 768'));
    expect(text('design-export-summary')).toBe('12 pages: 6 screens × 2 sizes');
    await click(byRole('checkbox', 'Include every state'));
    expect(text('design-export-summary')).toBe('18 pages: (6 screens + 3 states) × 2 sizes');
    await tickOnly(['Home']);
    // one page of a PDF is still a PDF, so its Go and summary do not turn singular as an image's do
    expect(text('design-export-summary')).toBe('2 pages: 1 screen × 2 sizes');
    await click(byRole('checkbox', 'Desktop 1280'));
    expect(text('design-export-summary')).toBe('1 page: 1 screen × 1 size');
    expect(clean(go().textContent)).toBe('Export PDF…');
    await click(go());
    // Home declares no state, so the states box is off for it
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'pdf', version: 3, screens: ['home'], includeStates: false, sizes: [768] });
    await click(byRole('checkbox', 'Tablet 768'));
    expect(text('design-export-need')).toBe('Tick at least one size to export.');
    expect(go().getAttribute('aria-disabled')).toBe('true');
  });

  it('shows the limit line past 1,024 PDF pages', async () => {
    const many = Array.from({ length: 64 }, (_, index): DesignExportScreen => ({ id: `s${index}`, title: `Screen ${index}`, states: Array.from({ length: 15 }, (_, state) => `state ${state}`) }));
    const version: DesignExportVersion = {
      version: 1, finishedAt: 1, size: 1024, decisions: 1, screens: 64, referencesSize: 0, references: 0, feedback: 0,
      pages: { screens: many.map((screen) => screen.id), sizes: SIZES, mainSize: 1280 },
    };
    await open({ ...REQUEST, versions: [version], screens: many });
    await chooseFormat('PDF');
    await click(byRole('checkbox', 'Include every state'));
    expect(text('design-export-summary')).toBe('1,024 pages: (64 screens + 960 states) × 1 size');
    expect(go().getAttribute('aria-disabled')).toBeNull();
    await click(byRole('checkbox', 'Tablet 768'));
    expect(text('design-export-need')).toBe('Up to 1,024 pages per export. Untick screens, sizes or states.');
    expect(go().getAttribute('aria-disabled')).toBe('true');
    await click(go());
    expect(api.designExportStart).not.toHaveBeenCalled();
  });

  it('counts images, singular for one, with the per-count Go label', async () => {
    await open();
    await chooseFormat('Image');
    expect(text('design-export-summary')).toBe('6 images: 6 screens × 1 size, saved as a .zip');
    expect(clean(go().textContent)).toBe('Export images…');
    await tickOnly(['Home']);
    expect(text('design-export-summary')).toBe('1 image, saved as a PNG');
    expect(clean(go().textContent)).toBe('Export image…');
    await click(byRole('button', 'Select all'));
    await click(byRole('checkbox', 'Tablet 768'));
    expect(text('design-export-summary')).toBe('12 images: 6 screens × 2 sizes, saved as a .zip');
    expect(go().getAttribute('aria-disabled')).toBeNull();
    await click(byRole('checkbox', 'Include every state'));
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'png', version: 3, screens: SCREENS.map((screen) => screen.id), includeStates: true, sizes: [768, 1280] });
  });

  it('names each size by its device class and width, whatever its breakpoint is called', async () => {
    const sizes = [{ name: 'base', width: 390 }, { name: 'md', width: 768 }, { name: '', width: 1023 }, { name: 'xl', width: 1024 }];
    await open({ ...REQUEST, versions: [{ ...(REQUEST.versions[2] as Exclude<DesignExportVersion, { unavailable: string }>), pages: { screens: ['home'], sizes, mainSize: 1024 } }] });
    await chooseFormat('Image');
    expect([...document.querySelectorAll('[data-testid="design-export-size-chip"]')].map((box) => nameOf(box))).toEqual(['Phone 390', 'Tablet 768', 'Tablet 1023', 'Desktop 1024']);
    expect([...document.querySelectorAll('[data-size-class]')].map((chip) => chip.getAttribute('data-size-class'))).toEqual(['phone', 'tablet', 'tablet', 'desktop']);
  });

  it('shows the limit line past 1,024 images and 2,048 HTML pages, with Go aria-disabled', async () => {
    const many = Array.from({ length: 64 }, (_, index): DesignExportScreen => ({ id: `s${index}`, title: `Screen ${index}`, states: Array.from({ length: 32 }, (_, state) => `state ${state}`) }));
    const version: DesignExportVersion = {
      version: 1, finishedAt: 1, size: 1024, decisions: 1, screens: 64, referencesSize: 0, references: 0, feedback: 0,
      pages: { screens: many.map((screen) => screen.id), sizes: SIZES, mainSize: 1280 },
    };
    await open({ ...REQUEST, versions: [version], screens: many });
    await chooseFormat('Image');
    await click(byRole('checkbox', 'Include every state'));
    expect(text('design-export-summary')).toBe('2,112 images: (64 screens + 2,048 states) × 1 size, saved as a .zip');
    expect(text('design-export-need')).toBe('Up to 1,024 pages per export. Untick screens, sizes or states.');
    expect(go().getAttribute('aria-disabled')).toBe('true');
    expect(describedBy(go())).toBe('Up to 1,024 pages per export. Untick screens, sizes or states.');
    await chooseFormat('Standalone HTML');
    expect(text('design-export-summary')).toBe('2,112 pages and an index, saved as a .zip');
    expect(text('design-export-need')).toBe('Up to 2,048 pages per export. Untick screens or states.');
    expect(go().getAttribute('aria-disabled')).toBe('true');
    await click(go());
    expect(api.designExportStart).not.toHaveBeenCalled();
    await click(byRole('checkbox', 'Screen 0'));
    await click(byRole('checkbox', 'Screen 1'));
    expect(text('design-export-summary')).toBe('2,046 pages and an index, saved as a .zip');
    expect(has('design-export-need')).toBe(false);
    expect(go().getAttribute('aria-disabled')).toBeNull();
  });

  it('names each screen box by its title when a screen id holds a space, which an id list would split', async () => {
    const spaced = SCREENS.map((screen) => ({ ...screen, id: `${screen.title} page:0123456789ab` }));
    const version: DesignExportVersion = { ...(REQUEST.versions[2] as Exclude<DesignExportVersion, { unavailable: string }>), pages: { screens: spaced.map((screen) => screen.id), sizes: SIZES, mainSize: 1280 } };
    await open({ ...REQUEST, versions: [version], screens: spaced });
    await chooseFormat('Standalone HTML');
    expect(screenBoxes().map((box) => [nameOf(box), describedBy(box)])).toEqual([
      ['Home', ''], ['Product', ''], ['Cart', '1 state'], ['Checkout', '1 state'], ['Search', '1 state'], ['Account', ''],
    ]);
    await click(byRole('checkbox', 'Cart'));
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toMatchObject({ screens: spaced.filter((screen) => screen.title !== 'Cart').map((screen) => screen.id) });
  });

  it('says why HTML, PDF and Image are off for a version without page facts on a server that builds pages', async () => {
    const [, , three] = REQUEST.versions;
    const { pages: _pages, ...bundleOnly } = three as Exclude<DesignExportVersion, { unavailable: string }>;
    await open({ ...REQUEST, versions: [REQUEST.versions[1]!, bundleOnly] });
    for (const name of ['Standalone HTML', 'PDF', 'Image']) {
      const radio = byRole('radio', name);
      expect(radio.hasAttribute('disabled')).toBe(true);
      expect(describedBy(radio)).toContain('This version exports as a bundle only.');
    }
    expect(describedBy(byRole('radio', 'Damocles bundle'))).not.toContain('This version exports as a bundle only.');
    expect(text('design-export-bundle-only')).toBe('This version exports as a bundle only.');
    expect(has('design-export-unavailable')).toBe(false);
    await chooseVersion('2');
    expect(has('design-export-bundle-only')).toBe(false);
    expect(byRole('radio', 'PDF').hasAttribute('disabled')).toBe(false);
  });

  it('disables HTML, PDF and Image on an old server with the update notice, and still exports the bundle', async () => {
    const versions = REQUEST.versions.map((choice) => {
      if ('unavailable' in choice) return choice;
      const { pages: _pages, ...bundleOnly } = choice;
      return bundleOnly;
    });
    await open({ ...REQUEST, versions, screens: [], pageFormats: { available: false, host: 'build-01' } });
    for (const name of ['Standalone HTML', 'PDF', 'Image']) {
      const radio = byRole('radio', name);
      expect(radio.hasAttribute('disabled')).toBe(true);
      expect(describedBy(radio)).toContain('Update the Damocles server on build-01 to export HTML, PDF and Image.');
    }
    expect(byRole('radio', 'Damocles bundle').hasAttribute('disabled')).toBe(false);
    expect(text('design-export-unavailable')).toBe('Update the Damocles server on build-01 to export HTML, PDF and Image.');
    await click(go());
    expect(vi.mocked(api.designExportStart).mock.calls[0]![0]).toStrictEqual({ requestId: 'export-1', format: 'bundle', version: 3, includeReferences: false });
  });
});

describe('DesignExportDialog running and failed phases', () => {
  const FILE = 'C:\\Users\\alexios\\Exports\\shop-v3-html.zip';

  async function startHtml(): Promise<void> {
    await open();
    await chooseFormat('Standalone HTML');
    await click(go());
  }

  it('shows the counted build line with one spinner, the page in hand, the file and Cancel', async () => {
    await startHtml();
    await push({ requestId: 'export-1', phase: 'building', built: 4, total: 6, page: 'Cart', file: FILE });
    expect(nameOf(dialog())).toBe('Exporting Shop v3 as HTML');
    expect(describedBy(dialog())).toBe('Builds a self-contained page for each screen. Cancel stops it and saves nothing.');
    expect(has('design-export-screens')).toBe(false);
    expect(has('design-export-go')).toBe(false);
    expect(text('design-export-build')).toBe('Building pages 4 of 6');
    const line = document.querySelector('[data-testid="design-export-build-step"]')!;
    expect(line.getAttribute('data-at')).toBe('now');
    expect(dialog().querySelectorAll('.d-spinning')).toHaveLength(1);
    expect(line.querySelectorAll('.d-spinning')).toHaveLength(1);
    expect(text('design-export-page')).toBe('Cart');
    expect(document.querySelector('[data-testid="design-export-page"]')!.querySelector('svg')).toBeNull();
    expect(text('design-export-file')).toBe(FILE);
    const bar = document.querySelector('[role="progressbar"]')!;
    expect(nameOf(bar)).toBe('Export progress');
    expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax'), bar.getAttribute('aria-valuetext')]).toEqual(['4', '6', 'Building pages 4 of 6']);
    await click(byRole('button', 'Cancel'));
    expect(api.designExportCancel).toHaveBeenCalledWith('export-1');
    expect(answers).toEqual([]);
  });

  it('keeps the scrim and Escape from stopping the work', async () => {
    await startHtml();
    await push({ requestId: 'export-1', phase: 'building', built: 1, total: 6, file: FILE });
    document.querySelector<HTMLElement>('.overlay-dialog')!.click();
    await flushPromises();
    await press('Escape');
    expect(api.designExportCancel).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
    expect(has('design-export-build')).toBe(true);
  });

  it('shows an indeterminate bar and no count line when main sends no counts', async () => {
    await open();
    await click(go());
    await push({ requestId: 'export-1', phase: 'building', file: 'C:\\x\\Shop v3.damocles-design' });
    expect(nameOf(dialog())).toBe('Exporting Shop v3 as a bundle');
    expect(describedBy(dialog())).toBe("Builds each screen's page into the bundle. Cancel stops it and saves nothing.");
    expect(has('design-export-build')).toBe(false);
    const bar = document.querySelector('[role="progressbar"]')!;
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(bar.className).toContain('d-sweep-bar');
  });

  it('marks the build line done while saving', async () => {
    await startHtml();
    await push({ requestId: 'export-1', phase: 'building', built: 6, total: 6, file: FILE });
    await push({ requestId: 'export-1', phase: 'saving', file: FILE });
    expect(text('design-export-build')).toBe('Building pages 6 of 6');
    expect(document.querySelector('[data-testid="design-export-build-step"]')!.getAttribute('data-at')).toBe('done');
    expect(text('design-export-file')).toBe(FILE);
    expect(document.querySelector('[role="progressbar"]')!.getAttribute('aria-valuenow')).toBe('6');
  });

  it('stacks a PNG export\'s render line under its build line, faint until the renders start, and the bar follows the line that runs', async () => {
    const png = 'C:\\Users\\alexios\\Exports\\shop-v3-png.zip';
    await open();
    await chooseFormat('Image');
    await click(byRole('checkbox', 'Tablet 768'));
    await click(go());
    await push({ requestId: 'export-1', phase: 'building', built: 2, total: 6, page: 'Product', file: png });
    expect(nameOf(dialog())).toBe('Exporting Shop v3 as PNG');
    expect(describedBy(dialog())).toBe('Builds a page for each screen, then renders it at each size. Cancel stops it and saves nothing.');
    expect(text('design-export-build')).toBe('Building pages 2 of 6');
    expect(text('design-export-render')).toBe('Rendering 0 of 12');
    const render = (): Element => document.querySelector('[data-testid="design-export-render-step"]')!;
    expect(render().getAttribute('data-at')).toBe('wait');
    expect(dialog().querySelectorAll('.d-spinning')).toHaveLength(1);
    // the live region names the step alone; the counts are the progress bar's, so no render is announced
    expect(status()).toBe('Building pages');
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 3, total: 12, page: 'Home · Tablet 768', file: png });
    expect(status()).toBe('Rendering pages');
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 4, total: 12, page: 'Home · Desktop 1280', file: png });
    expect(status()).toBe('Rendering pages');
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 3, total: 12, page: 'Home · Tablet 768', file: png });
    expect(nameOf(dialog())).toBe('Exporting Shop v3 as PNG');
    expect(text('design-export-build')).toBe('Building pages 6 of 6');
    expect(document.querySelector('[data-testid="design-export-build-step"]')!.getAttribute('data-at')).toBe('done');
    expect(text('design-export-render')).toBe('Rendering 3 of 12');
    expect(render().getAttribute('data-at')).toBe('now');
    expect(render().querySelectorAll('.d-spinning')).toHaveLength(1);
    expect(dialog().querySelectorAll('.d-spinning')).toHaveLength(1);
    expect(text('design-export-page')).toBe('Home · Tablet 768');
    const bar = document.querySelector('[role="progressbar"]')!;
    expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax'), bar.getAttribute('aria-valuetext')]).toEqual(['3', '12', 'Rendering 3 of 12']);
    await push({ requestId: 'export-1', phase: 'saving', file: png });
    expect(render().getAttribute('data-at')).toBe('done');
    expect(text('design-export-render')).toBe('Rendering 12 of 12');
    expect(status()).toBe('Saving the file');
    await click(byRole('button', 'Cancel'));
    expect(api.designExportCancel).toHaveBeenCalledWith('export-1');
  });

  it('runs a PDF export with its build and render lines, and the render line done while it saves', async () => {
    const pdf = 'C:\\Users\\alexios\\Exports\\shop-v3.pdf';
    await open();
    await chooseFormat('PDF');
    await click(go());
    await push({ requestId: 'export-1', phase: 'building', built: 1, total: 6, page: 'Home', file: pdf });
    expect(nameOf(dialog())).toBe('Exporting Shop v3 as PDF');
    expect(describedBy(dialog())).toBe('Builds a page for each screen, then renders it at each size. Cancel stops it and saves nothing.');
    expect(text('design-export-render')).toBe('Rendering 0 of 6');
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 5, total: 6, page: 'Account · Desktop 1280', file: pdf });
    expect(text('design-export-render')).toBe('Rendering 5 of 6');
    await push({ requestId: 'export-1', phase: 'saving', file: pdf });
    expect(text('design-export-render')).toBe('Rendering 6 of 6');
    expect(document.querySelector('[data-testid="design-export-render-step"]')!.getAttribute('data-at')).toBe('done');
    expect(text('design-export-file')).toBe(pdf);
  });

  it('ignores the state of another request', async () => {
    await startHtml();
    await push({ requestId: 'export-2', phase: 'building', built: 1, total: 6, file: FILE });
    expect(has('design-export-screens')).toBe(true);
  });

  it('says why a failed export stopped, and Close answers dismissed', async () => {
    await startHtml();
    await push({ requestId: 'export-1', phase: 'building', built: 2, total: 6, file: FILE });
    await push({ requestId: 'export-1', phase: 'failed', reason: 'The pages passed the 100 MiB limit for an export.' });
    expect(dialog().getAttribute('data-severity')).toBe('danger');
    expect(nameOf(dialog())).toBe("Caution Couldn't export Shop v3");
    expect(describedBy(dialog())).toBe('The export stopped and saved nothing. Check the screen in the design, then export again.');
    expect(text('design-export-reason')).toBe('The pages passed the 100 MiB limit for an export.');
    expect(has('design-export-build')).toBe(false);
    expect(queryRole('button', 'Cancel')).toBeNull();
    expect(document.activeElement).toBe(byRole('button', 'Close'));
    await click(byRole('button', 'Close'));
    expect(answers).toEqual([{ kind: 'dismissed' }]);
  });
});

describe('DesignExportDialog in Greek', () => {
  it('reads in Greek', async () => {
    await applyShellLocale('el');
    await open();
    expect(nameOf(dialog())).toBe('Εξαγωγή Shop');
    expect(byRole('radio', 'Αυτόνομο HTML')).toBeTruthy();
    expect(clean(go().textContent)).toBe('Εξαγωγή πακέτου…');
    expect(text('design-export-carries')).toBe('Περιέχει 7 αποφάσεις, 6 οθόνες και το ιστορικό v1 έως v3.');
    await chooseFormat('Αυτόνομο HTML');
    expect(text('design-export-screen-count')).toBe('6 από 6');
    expect(text('design-export-summary')).toBe('6 σελίδες και ένα ευρετήριο, αποθηκεύονται σε .zip');
    expect(clean(go().textContent)).toBe('Εξαγωγή HTML…');
    await tickOnly(['Home'], 'Καμία');
    expect(text('design-export-summary')).toBe('1 σελίδα, αποθηκεύεται ως αρχείο HTML');
    expect(describedBy(byRole('checkbox', 'Συμπερίληψη κάθε κατάστασης'))).toBe('Οι επιλεγμένες οθόνες δεν δηλώνουν άλλες καταστάσεις.');
    await chooseFormat('Εικόνα');
    await click(byRole('button', 'Επιλογή όλων'));
    expect(text('design-export-summary')).toBe('6 εικόνες: 6 οθόνες × 1 μέγεθος, αποθηκεύονται σε .zip');
    await click(byRole('button', 'Καμία'));
    expect(text('design-export-need')).toBe('Επιλέξτε τουλάχιστον μία οθόνη για εξαγωγή.');
    await chooseFormat('Αυτόνομο HTML');
    await click(byRole('checkbox', 'Home'));
    await click(go());
    await push({ requestId: 'export-1', phase: 'building', built: 1, total: 1, file: 'C:\\x\\shop-v3-home.html' });
    expect(nameOf(dialog())).toBe('Εξαγωγή Shop v3 ως HTML');
    expect(text('design-export-build')).toBe('Δημιουργία σελίδων 1 από 1');
  });

  it('names sizes and the render line in Greek', async () => {
    await applyShellLocale('el');
    await open();
    await chooseFormat('Εικόνα');
    expect([...document.querySelectorAll('[data-testid="design-export-size-chip"]')].map((box) => nameOf(box))).toEqual(['Κινητό 390', 'Ταμπλέτα 768', 'Υπολογιστής 1280']);
    await click(go());
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 1, total: 6, file: 'C:\\x\\shop-v3-png.zip' });
    expect(nameOf(dialog())).toBe('Εξαγωγή Shop v3 ως PNG');
    expect(text('design-export-render')).toBe('Απόδοση 1 από 6');
  });

  it('counts and runs a PDF in Greek', async () => {
    await applyShellLocale('el');
    await open();
    await chooseFormat('Έγγραφο PDF');
    expect(text('design-export-summary')).toBe('6 σελίδες: 6 οθόνες × 1 μέγεθος');
    await click(byRole('checkbox', 'Ταμπλέτα 768'));
    expect(text('design-export-summary')).toBe('12 σελίδες: 6 οθόνες × 2 μεγέθη');
    expect(clean(go().textContent)).toBe('Εξαγωγή PDF…');
    await click(go());
    await push({ requestId: 'export-1', phase: 'rendering', rendered: 1, total: 12, file: 'C:\\x\\shop-v3.pdf' });
    expect(nameOf(dialog())).toBe('Εξαγωγή Shop v3 ως PDF');
    expect(describedBy(dialog())).toBe('Δημιουργεί μια σελίδα για κάθε οθόνη και μετά την αποδίδει σε κάθε μέγεθος. Η ακύρωση το σταματά χωρίς να αποθηκεύσει τίποτα.');
  });
});
