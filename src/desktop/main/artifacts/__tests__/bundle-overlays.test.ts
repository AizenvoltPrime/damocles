import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ WebContentsView: vi.fn(), session: {}, nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() }, protocol: {} }));

import { artifactExportRequest, bundleImportRequest, chatPickerRequest, designExportRequest, exportChoice, importChoice, parseDesignExportStart, type DesignExportRequest } from '../bundle-overlays';
import { parseOverlayAnswer } from '../../overlay';
import { fillMessage, l, type LocalizedText } from '../../../../shared/localized-text';
import type { ArtifactBundleSummary, BundleSummary, DesignBundleSummary, DesignVersionList, DesignVersionScreen } from '../../../../shared/types/bundles';
import type { OverlayRequest } from '../../../preload/overlay-channels';

const CHAT_ID = '0193f2c1-7a4e-7c1d-9b2e-5f0a1c3d8e21';
const artifact = (extra: Partial<ArtifactBundleSummary> = {}): ArtifactBundleSummary => ({
  kind: 'artifact', title: 'CI heatmap', versions: 3, size: 43_008, exportedAt: 1_778_587_200_000, appVersion: '0.42.0', includesState: false, tools: [],
  chatId: CHAT_ID, name: 'ci-heatmap-5c0e7b19', folder: `/home/u/.damocles/artifacts/${CHAT_ID}/ci-heatmap-5c0e7b19/`, ...extra,
});
const render = (text: LocalizedText): string => fillMessage(text.message, (text.args ?? []).map(String));
const t = (message: string, ...args: Array<string | number>): string => fillMessage(message, args);
const FILE = '/home/u/Downloads/ci-heatmap.damocles-artifact';

const exportRequest = (stateBytes?: number): OverlayRequest => artifactExportRequest({ title: 'Release dashboard', version: 12, ...(stateBytes === undefined ? {} : { stateBytes }) })!;
const importRequest = (summary: BundleSummary): OverlayRequest => bundleImportRequest(summary, 'Release planning', FILE, render)!;

describe('the export dialog request', () => {
  it('carries the title, version and saved state size, with hidden characters escaped', () => {
    expect(artifactExportRequest({ title: 'Release dashboard', version: 12, stateBytes: 2048 })).toEqual({ kind: 'artifactExport', title: 'Release dashboard', version: 12, stateBytes: 2048 });
    expect(artifactExportRequest({ title: 'Release dashboard' })).toEqual({ kind: 'artifactExport', title: 'Release dashboard' });
    expect(artifactExportRequest({ title: 'a\u202eb' })?.title).not.toContain('\u202e');
  });

  it('cuts a long title, which is only shown, and is refused past its other bounds', () => {
    expect(artifactExportRequest({ title: '\u202e'.repeat(120) })?.title).toBe('\\u{202E}'.repeat(25));
    expect(artifactExportRequest({ title: '' })).toBeUndefined();
    expect(artifactExportRequest({ title: 'x', version: 0 })).toBeUndefined();
    expect(artifactExportRequest({ title: 'x', version: 1.5 })).toBeUndefined();
    expect(artifactExportRequest({ title: 'x', stateBytes: -1 })).toBeUndefined();
  });
});

describe('the export dialog answer', () => {
  it('takes exactly a format and the saved state box', () => {
    const request = exportRequest(2048);
    expect(parseOverlayAnswer({ kind: 'artifactExport', format: 'bundle', includeState: true }, request)).toEqual({ kind: 'artifactExport', format: 'bundle', includeState: true });
    for (const format of ['html', 'pdf', 'png']) expect(parseOverlayAnswer({ kind: 'artifactExport', format, includeState: false }, request)).toEqual({ kind: 'artifactExport', format, includeState: false });
    expect(parseOverlayAnswer({ kind: 'dismissed' }, request)).toEqual({ kind: 'dismissed' });
  });

  it('takes saved state with a bundle or Standalone HTML of a page that may have some', () => {
    for (const format of ['bundle', 'html']) {
      for (const request of [exportRequest(2048), exportRequest()]) expect(parseOverlayAnswer({ kind: 'artifactExport', format, includeState: true }, request)).toEqual({ kind: 'artifactExport', format, includeState: true });
    }
  });

  it('refuses saved state with PDF or PNG, or for a page that saved nothing', () => {
    for (const format of ['pdf', 'png']) {
      for (const request of [exportRequest(2048), exportRequest()]) expect(parseOverlayAnswer({ kind: 'artifactExport', format, includeState: true }, request)).toBeUndefined();
    }
    for (const format of ['bundle', 'html']) expect(parseOverlayAnswer({ kind: 'artifactExport', format, includeState: true }, exportRequest(0))).toBeUndefined();
  });

  it('refuses another format, a missing or extra field, and a non-boolean box', () => {
    const request = exportRequest(2048);
    expect(parseOverlayAnswer({ kind: 'artifactExport', format: 'zip', includeState: false }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'artifactExport', format: 'bundle' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'artifactExport', format: 'bundle', includeState: 'yes' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'artifactExport', format: 'bundle', includeState: false, path: '/tmp/x' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'import' }, request)).toBeUndefined();
  });

  it('reads Cancel as no export', () => {
    expect(exportChoice({ kind: 'artifactExport', format: 'pdf', includeState: false })).toEqual({ format: 'pdf', includeState: false });
    expect(exportChoice({ kind: 'dismissed' })).toBeUndefined();
  });
});

describe('the import summary request', () => {
  it('carries an artifact summary, the chat title and the file', () => {
    const tools = [{ kind: 'model' }, { kind: 'tool', name: 'linear_search_issues', server: 'Linear' }] as const;
    expect(bundleImportRequest(artifact({ tools }), 'Release planning', FILE, render)).toEqual({ kind: 'bundleImport', file: FILE, chatTitle: 'Release planning', summary: artifact({ tools }) });
  });

  it('renders a bad bundle\'s cause and keeps a newer one as it is', () => {
    expect(bundleImportRequest({ kind: 'bad', cause: l('The entry {0} is not allowed.', 'x') }, 'Chat', FILE, render)?.summary).toEqual({ kind: 'bad', cause: 'The entry x is not allowed.' });
    expect(bundleImportRequest({ kind: 'newer', schemaVersion: 3, supported: 1 }, 'Chat', FILE, render)?.summary).toEqual({ kind: 'newer', schemaVersion: 3, supported: 1 });
  });

  it('escapes hidden characters in what the bundle wrote', () => {
    const summary = bundleImportRequest(artifact({ title: 'CI\u202e heatmap', tools: [{ kind: 'tool', name: 'a\u200bb' }] }), 'Chat', FILE, render)?.summary;
    expect(summary?.kind === 'artifact' && summary.title).not.toContain('\u202e');
    expect(summary?.kind === 'artifact' && summary.tools[0]?.kind === 'tool' && summary.tools[0].name).not.toContain('\u200b');
  });

  it('cuts the titles and the file, which are only shown, so a long one still shows the summary', () => {
    const request = bundleImportRequest(artifact({ title: '\u202e'.repeat(120) }), 'c'.repeat(300), `/${'d'.repeat(5000)}`, render);
    expect(request?.chatTitle).toBe('c'.repeat(200));
    expect(request?.file).toBe(`/${'d'.repeat(4095)}`);
    expect(request?.summary.kind === 'artifact' && request.summary.title).toBe('\\u{202E}'.repeat(25));
  });

  it('is refused for a summary out of bounds', () => {
    expect(bundleImportRequest(artifact({ name: '../etc' }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ chatId: 'a.b' }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ versions: 0 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ size: -1 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ tools: Array.from({ length: 33 }, () => ({ kind: 'model' as const })) }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ tools: [{ kind: 'tool', name: 'x'.repeat(129) }] }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact({ tools: [{ kind: 'grant' } as never] }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest({ kind: 'newer', schemaVersion: 0, supported: 1 }, 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(artifact(), '', FILE, render)).toBeUndefined();
  });
});

describe('the import summary answer', () => {
  it('takes import only from an artifact summary', () => {
    const request = importRequest(artifact());
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'import' }, request)).toEqual({ kind: 'bundleImport', choice: 'import' });
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'chooseAnother' }, request)).toBeUndefined();
  });

  it('takes Choose another file only from a newer or bad bundle', () => {
    for (const summary of [{ kind: 'newer', schemaVersion: 3, supported: 1 }, { kind: 'bad', cause: l('Bad.') }] as const) {
      const request = importRequest(summary);
      expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'chooseAnother' }, request)).toEqual({ kind: 'bundleImport', choice: 'chooseAnother' });
      expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'import' }, request)).toBeUndefined();
    }
  });

  it('refuses an extra field or another choice', () => {
    const request = importRequest(artifact());
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'import', name: 'other' }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'overwrite' }, request)).toBeUndefined();
  });

  it('reads Cancel, Escape and the scrim as cancel', () => {
    expect(importChoice({ kind: 'bundleImport', choice: 'import' })).toBe('import');
    expect(importChoice({ kind: 'bundleImport', choice: 'chooseAnother' })).toBe('chooseAnother');
    expect(importChoice({ kind: 'dismissed' })).toBe('cancel');
  });
});

const OLD = l('Finished before Damocles kept version files');
const HOME = 'S1-home:0123456789ab';
const CART = 'S2-cart:0123456789ab';
const SCREENS: DesignVersionScreen[] = [
  { id: HOME, stem: 'S1-home', title: 'Home', states: [] },
  { id: CART, stem: 'S2-cart', title: 'Cart', states: ['empty', 'error'] },
];
const PAGES = { screens: [HOME, CART], sizes: [{ name: 'base', width: 390 }, { name: 'lg', width: 1280 }], mainSize: 1280 };
const designList = (extra: Partial<DesignVersionList> = {}): DesignVersionList => ({
  title: 'Dashboard redesign',
  versions: [
    { version: 1, finishedAt: 1_000, unavailable: OLD },
    { version: 2, finishedAt: 2_000, size: 409_600, decisions: 6, screens: 4, referencesSize: 0, references: 0, feedback: 0 },
    { version: 3, finishedAt: 3_000, size: 655_360, decisions: 11, screens: 6, referencesSize: 3_643_801, references: 5, feedback: 12, pages: PAGES },
  ],
  screens: SCREENS,
  ...extra,
});
const REQUEST_ID = 'b0c3a1e2-7d4f-4c1a-9e2b-5f0a1c3d8e21';
const AVAILABLE = { available: true } as const;
const designExport = (extra: Partial<DesignVersionList> = {}): DesignExportRequest => designExportRequest(designList(extra), render, REQUEST_ID, AVAILABLE)!;

describe('the design export dialog request', () => {
  it('carries the title, each version with its size, references and pages, the screens table, and the page formats', () => {
    expect(designExportRequest(designList(), render, REQUEST_ID, AVAILABLE)).toEqual({
      kind: 'designExport', requestId: REQUEST_ID, title: 'Dashboard redesign',
      versions: [
        { version: 1, finishedAt: 1_000, unavailable: 'Finished before Damocles kept version files' },
        { version: 2, finishedAt: 2_000, size: 409_600, decisions: 6, screens: 4, referencesSize: 0, references: 0, feedback: 0 },
        { version: 3, finishedAt: 3_000, size: 655_360, decisions: 11, screens: 6, referencesSize: 3_643_801, references: 5, feedback: 12, pages: PAGES },
      ],
      screens: [{ id: HOME, title: 'Home', states: [] }, { id: CART, title: 'Cart', states: ['empty', 'error'] }],
      pageFormats: { available: true },
    });
  });

  it('names the host whose server cannot build pages, and offers no screens from a server that sent none', () => {
    const { screens: _none, ...old } = designList({ versions: [designList().versions[1]!] });
    expect(designExportRequest(old, render, REQUEST_ID, { available: false, host: 'build-box' })).toMatchObject({ screens: [], pageFormats: { available: false, host: 'build-box' } });
  });

  it('is refused past its bounds, out of order, or with no version that can be exported', () => {
    const [old, two, three] = designList().versions;
    const request = (extra: Partial<DesignVersionList>): unknown => designExportRequest(designList(extra), render, REQUEST_ID, AVAILABLE);
    expect(request({ title: '' })).toBeUndefined();
    expect(request({ title: 'x'.repeat(201) })).toBeUndefined();
    expect(request({ versions: [] })).toBeUndefined();
    expect(request({ versions: [old!] })).toBeUndefined();
    expect(request({ versions: [three!, two!] })).toBeUndefined();
    expect(request({ versions: [two!, two!] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, version: 0 }] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, size: -1 }] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, decisions: 1.5 }] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, finishedAt: Number.NaN }] })).toBeUndefined();
    expect(request({ versions: Array.from({ length: 4097 }, (_, index) => ({ ...two!, version: index + 1 })) })).toBeUndefined();
    expect(request({ versions: [{ ...two!, referencesSize: -1 }] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, references: Number.POSITIVE_INFINITY }] })).toBeUndefined();
    expect(request({ versions: [{ ...two!, feedback: 0.5 }] })).toBeUndefined();
  });

  it('is refused for pages that name a screen the table lacks, a main size not among the sizes, or a malformed screen', () => {
    const [, two] = designList().versions;
    const withPages = (pages: unknown, screens: unknown = SCREENS): unknown => designExportRequest(designList({ versions: [{ ...two!, pages } as never], screens: screens as never }), render, REQUEST_ID, AVAILABLE);
    expect(withPages(PAGES)).toBeDefined();
    expect(withPages({ ...PAGES, screens: [HOME, 'S9-gone:0123456789ab'] })).toBeUndefined();
    expect(withPages({ ...PAGES, screens: [HOME, HOME] })).toBeUndefined();
    expect(withPages({ ...PAGES, screens: [] })).toBeUndefined();
    expect(withPages({ ...PAGES, mainSize: 1024 })).toBeUndefined();
    expect(withPages({ ...PAGES, sizes: [{ name: 'lg', width: 1280 }, { name: 'base', width: 390 }] })).toBeUndefined();
    expect(withPages({ ...PAGES, sizes: [{ name: 'base', width: 0 }, { name: 'lg', width: 1280 }] })).toBeUndefined();
    expect(withPages(PAGES, [SCREENS[0], { ...SCREENS[1], states: ['a b'] }])).toBeUndefined();
    expect(withPages(PAGES, [SCREENS[0], { ...SCREENS[1], id: 'x'.repeat(513) }])).toBeUndefined();
    expect(withPages(PAGES, [...SCREENS, SCREENS[0]])).toBeUndefined();
  });

  it('offers only the sizes the design renderer renders, and a version whose main size it cannot render as a bundle only', () => {
    const [, two] = designList().versions;
    const withPages = (pages: unknown): DesignExportRequest | undefined => designExportRequest(designList({ versions: [{ ...two!, pages } as never] }), render, REQUEST_ID, AVAILABLE);
    const sizes = [{ name: '', width: 200 }, { name: 'base', width: 390 }, { name: 'lg', width: 1280 }, { name: '', width: 2561 }];
    expect(withPages({ ...PAGES, sizes })?.versions[0]).toMatchObject({ pages: { sizes: [{ name: 'base', width: 390 }, { name: 'lg', width: 1280 }], mainSize: 1280 } });
    const unrenderable = withPages({ ...PAGES, sizes, mainSize: 2561 });
    expect(unrenderable?.versions[0]).toEqual({ version: 2, finishedAt: 2_000, size: 409_600, decisions: 6, screens: 4, referencesSize: 0, references: 0, feedback: 0 });
    expect(withPages({ ...PAGES, sizes: [{ name: '', width: 4000 }], mainSize: 4000 })?.versions[0]).not.toHaveProperty('pages');
  });

  it('cuts a long reason and escapes hidden characters, in a reason and a screen title', () => {
    const request = designExportRequest(designList({ versions: [{ version: 1, finishedAt: 1, unavailable: l('a\u202eb'.repeat(2000)) }, designList().versions[2]!], screens: [SCREENS[0]!, { ...SCREENS[1]!, title: 'Ca\u202ert' }] }), render, REQUEST_ID, AVAILABLE);
    const reason = request && 'unavailable' in request.versions[0]! ? request.versions[0].unavailable : '';
    expect(reason.length).toBe(2000);
    expect(reason).not.toContain('\u202e');
    expect(request?.screens[1]!.title).not.toContain('\u202e');
  });
});

describe('the design export dialog\'s Go', () => {
  const bundle = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ requestId: REQUEST_ID, format: 'bundle', version: 3, includeReferences: false, ...extra });
  const html = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ requestId: REQUEST_ID, format: 'html', version: 3, screens: [HOME, CART], includeStates: true, ...extra });

  it('takes exactly a bundle of an exportable version the request offered, with references only where it has some', () => {
    const request = designExport();
    expect(parseDesignExportStart(bundle({ includeReferences: true }), request)).toEqual(bundle({ includeReferences: true }));
    expect(parseDesignExportStart(bundle({ version: 2 }), request)).toEqual(bundle({ version: 2 }));
    expect(parseDesignExportStart(bundle({ version: 2, includeReferences: true }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ version: 1 }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ version: 4 }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ version: '3' }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ includeReferences: 'yes' }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ path: '/tmp/x' }), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle({ screens: [HOME] }), request)).toBeUndefined();
    const { includeReferences: _missing, ...short } = bundle();
    expect(parseDesignExportStart(short, request)).toBeUndefined();
  });

  it('takes exactly HTML of ticked screens the version has, each once, and the states box', () => {
    const request = designExport();
    expect(parseDesignExportStart(html(), request)).toEqual(html());
    expect(parseDesignExportStart(html({ screens: [CART], includeStates: false }), request)).toEqual(html({ screens: [CART], includeStates: false }));
    expect(parseDesignExportStart(html({ screens: [] }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ screens: [HOME, HOME] }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ screens: ['S9-gone:0123456789ab'] }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ screens: HOME }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ includeStates: 1 }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ includeReferences: false }), request)).toBeUndefined();
    // a version without pages exports as a bundle only
    expect(parseDesignExportStart(html({ version: 2 }), request)).toBeUndefined();
  });

  it.each(['png', 'pdf'])('takes exactly %s of ticked screens at sizes the version has, each once and ascending', (format) => {
    const request = designExport();
    const png = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...html(), format, sizes: [390, 1280], ...extra });
    expect(parseDesignExportStart(png(), request)).toEqual(png());
    expect(parseDesignExportStart(png({ screens: [HOME], sizes: [1280], includeStates: false }), request)).toEqual(png({ screens: [HOME], sizes: [1280], includeStates: false }));
    expect(parseDesignExportStart(png({ sizes: [] }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ sizes: [768] }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ sizes: [1280, 390] }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ sizes: [390, 390] }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ sizes: ['390'] }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ sizes: 390 }), request)).toBeUndefined();
    expect(parseDesignExportStart(png({ screens: [] }), request)).toBeUndefined();
    expect(parseDesignExportStart(html({ sizes: [390] }), request)).toBeUndefined();
    const { sizes: _missing, ...short } = png();
    expect(parseDesignExportStart(short, request)).toBeUndefined();
    expect(parseDesignExportStart(png({ version: 2 }), request)).toBeUndefined();
  });

  it.each(['png', 'pdf'])('refuses more than 1,024 units of %s, counting states and sizes', (format) => {
    const ids = Array.from({ length: 64 }, (_, index) => `S${index}-s:0123456789ab`);
    const screens = ids.map((id) => ({ id, stem: id.split(':')[0]!, title: id, states: Array.from({ length: 7 }, (_, state) => `s${state}`) }));
    const pages = { ...PAGES, screens: ids };
    const request = designExportRequest(designList({ versions: [{ ...(designList().versions[2] as object), pages } as never], screens }), render, REQUEST_ID, AVAILABLE)!;
    const png = (sizes: number[], includeStates: boolean): Record<string, unknown> => ({ requestId: REQUEST_ID, format, version: 3, screens: ids, includeStates, sizes });
    // 64 screens with 7 states each are 512 pages: 1,024 images at two sizes
    expect(parseDesignExportStart(png([390, 1280], true), request)).toEqual(png([390, 1280], true));
    const nine = designExportRequest(designList({ versions: [{ ...(designList().versions[2] as object), pages } as never], screens: [...screens.slice(0, 63), { ...screens[63]!, states: [...screens[63]!.states, 'extra'] }] }), render, REQUEST_ID, AVAILABLE)!;
    expect(parseDesignExportStart(png([390, 1280], true), nine)).toBeUndefined();
    expect(parseDesignExportStart(png([390], true), nine)).toBeDefined();
  });

  it('refuses another dialog\'s requestId, a format this build does not run, and anything that is not an object', () => {
    const request = designExport();
    expect(parseDesignExportStart(html({ requestId: 'another' }), request)).toBeUndefined();
    for (const format of ['zip', 'jpeg']) expect(parseDesignExportStart(html({ format, sizes: [390] }), request)).toBeUndefined();
    // a PDF is sized, so it names its sizes
    expect(parseDesignExportStart(html({ format: 'pdf' }), request)).toBeUndefined();
    expect(parseDesignExportStart([html()], request)).toBeUndefined();
    expect(parseDesignExportStart(null, request)).toBeUndefined();
  });

  it('refuses page formats when the chat\'s server cannot build pages', () => {
    const request = designExportRequest(designList(), render, REQUEST_ID, { available: false, host: 'build-box' })!;
    expect(parseDesignExportStart(html(), request)).toBeUndefined();
    expect(parseDesignExportStart(bundle(), request)).toEqual(bundle());
  });

  it('refuses more than 2,048 pages, counting each ticked screen\'s states when they are included', () => {
    const ids = Array.from({ length: 64 }, (_, index) => `S${index}-s:0123456789ab`);
    const screens = ids.map((id) => ({ id, stem: id.split(':')[0]!, title: id, states: Array.from({ length: 31 }, (_, state) => `s${state}`) }));
    const pages = { ...PAGES, screens: ids };
    const request = designExportRequest(designList({ versions: [{ ...(designList().versions[2] as object), pages } as never], screens }), render, REQUEST_ID, AVAILABLE)!;
    // 64 screens with 31 states each are 2,048 pages
    expect(parseDesignExportStart(html({ screens: ids }), request)).toEqual(html({ screens: ids }));
    const over = [...screens.slice(0, 63), { ...screens[63]!, states: [...screens[63]!.states, 'extra'] }];
    expect(designExportRequest(designList({ versions: [{ ...(designList().versions[2] as object), pages } as never], screens: over }), render, REQUEST_ID, AVAILABLE)).toBeUndefined();
  });
});

describe('the design import summary', () => {
  const summary = (extra: Partial<DesignBundleSummary> = {}): DesignBundleSummary => ({
    kind: 'design', title: 'Checkout redesign', version: 4, versions: [1, 2, 3, 4].map((version) => ({ version, finishedAt: version * 1000 })),
    decisions: 11, screens: 6, size: 1_887_437, exportedAt: 1_778_587_200_000, appVersion: '0.42.0', includesReferences: true,
    chatId: CHAT_ID, name: 'checkout-redesign-i7c21e9a', folder: `/home/u/.damocles/designs/${CHAT_ID}/checkout-redesign-i7c21e9a/`, ...extra,
  });

  it('carries a design summary as it is, and takes import from it', () => {
    const request = bundleImportRequest(summary(), 'Release planning', FILE, render);
    expect(request).toEqual({ kind: 'bundleImport', file: FILE, chatTitle: 'Release planning', summary: summary() });
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'import' }, request!)).toEqual({ kind: 'bundleImport', choice: 'import' });
    expect(parseOverlayAnswer({ kind: 'bundleImport', choice: 'chooseAnother' }, request!)).toBeUndefined();
  });

  it('cuts a long title, which is only shown', () => {
    const view = bundleImportRequest(summary({ title: 'x'.repeat(300) }), 'Chat', FILE, render)?.summary;
    expect(view?.kind === 'design' && view.title).toBe('x'.repeat(200));
  });

  it('is refused for a summary out of bounds', () => {
    const versions = summary().versions;
    expect(bundleImportRequest(summary({ name: '../etc' }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ chatId: 'a.b' }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ version: 0 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ version: 5 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ versions: [] }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ versions: [...versions].reverse(), version: 1 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ versions: [{ version: 4, finishedAt: -1 }] }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ decisions: -1 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ screens: 1.5 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ size: -1 }), 'Chat', FILE, render)).toBeUndefined();
    expect(bundleImportRequest(summary({ includesReferences: 'yes' as never }), 'Chat', FILE, render)).toBeUndefined();
  });

  it('keeps only the fields it knows from each history entry', () => {
    const view = bundleImportRequest(summary({ versions: [{ version: 4, finishedAt: 1, chatId: 'x' } as never] }), 'Chat', FILE, render)?.summary;
    expect(view?.kind === 'design' && view.versions).toEqual([{ version: 4, finishedAt: 1 }]);
  });
});

describe('the chat picker', () => {
  const chats = [
    { panelId: 'p-1', title: 'Flaky test triage', project: 'acme-web', selected: false },
    { panelId: 'p-2', title: 'Release planning', project: 'acme-web', selected: true },
    { panelId: 'p-3', title: 'New chat', project: 'docs', selected: false },
  ];

  it('lists the open chats with the selected one first and marked, each id its panel id', () => {
    const { placeholder, items } = chatPickerRequest('ci-heatmap.damocles-artifact', chats, t);
    expect(placeholder).toBe('Import ci-heatmap.damocles-artifact into which chat?');
    expect(items).toEqual([
      { id: 'p-2', label: 'Release planning', description: 'acme-web', current: true },
      { id: 'p-1', label: 'Flaky test triage', description: 'acme-web' },
      { id: 'p-3', label: 'New chat', description: 'docs' },
    ]);
  });

  it('cuts a long name between pieces with an ellipsis, never inside an escape or a surrogate pair', () => {
    const { placeholder, items } = chatPickerRequest('\u0007'.repeat(100), [{ panelId: 'p-1', title: '😀'.repeat(150), project: 'docs', selected: false }], t);
    expect(placeholder).toBe(`Import ${'\\u{7}'.repeat(31)}… into which chat?`);
    expect(items[0]!.label).toBe(`${'😀'.repeat(99)}…`);
  });

  it('with no chat open, says to open a project first in a row that cannot be picked', () => {
    const { items } = chatPickerRequest('ci-heatmap.damocles-artifact', [], t);
    expect(items).toEqual([{ id: 'none', label: 'Open a project first, then open the bundle again.', info: true }]);
  });
});
