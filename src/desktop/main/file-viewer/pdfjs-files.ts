// The pdf.js files a PDF view loads from its own origin under /pdfjs/: the viewer build (vite.viewer.config.ts) copies exactly
// these and their licenses into dist/desktop-viewer/pdfjs/, viewer-page.ts serves only these, and
// scripts/verify-desktop-package.ts checks the packed set. Imports nothing, so the build config can read it.

// The Adobe CMaps a CJK font's text needs, as cmaps/<name>.bcmap.
const CMAPS: readonly string[] = [
  '78-EUC-H', '78-EUC-V', '78-H', '78-RKSJ-H', '78-RKSJ-V', '78-V', '78ms-RKSJ-H', '78ms-RKSJ-V', '83pv-RKSJ-H',
  '90ms-RKSJ-H', '90ms-RKSJ-V', '90msp-RKSJ-H', '90msp-RKSJ-V', '90pv-RKSJ-H', '90pv-RKSJ-V', 'Add-H', 'Add-RKSJ-H',
  'Add-RKSJ-V', 'Add-V', 'Adobe-CNS1-0', 'Adobe-CNS1-1', 'Adobe-CNS1-2', 'Adobe-CNS1-3', 'Adobe-CNS1-4', 'Adobe-CNS1-5',
  'Adobe-CNS1-6', 'Adobe-CNS1-UCS2', 'Adobe-GB1-0', 'Adobe-GB1-1', 'Adobe-GB1-2', 'Adobe-GB1-3', 'Adobe-GB1-4',
  'Adobe-GB1-5', 'Adobe-GB1-UCS2', 'Adobe-Japan1-0', 'Adobe-Japan1-1', 'Adobe-Japan1-2', 'Adobe-Japan1-3', 'Adobe-Japan1-4',
  'Adobe-Japan1-5', 'Adobe-Japan1-6', 'Adobe-Japan1-UCS2', 'Adobe-Korea1-0', 'Adobe-Korea1-1', 'Adobe-Korea1-2',
  'Adobe-Korea1-UCS2', 'B5-H', 'B5-V', 'B5pc-H', 'B5pc-V', 'CNS-EUC-H', 'CNS-EUC-V', 'CNS1-H', 'CNS1-V', 'CNS2-H', 'CNS2-V',
  'ETen-B5-H', 'ETen-B5-V', 'ETenms-B5-H', 'ETenms-B5-V', 'ETHK-B5-H', 'ETHK-B5-V', 'EUC-H', 'EUC-V', 'Ext-H', 'Ext-RKSJ-H',
  'Ext-RKSJ-V', 'Ext-V', 'GB-EUC-H', 'GB-EUC-V', 'GB-H', 'GB-V', 'GBK-EUC-H', 'GBK-EUC-V', 'GBK2K-H', 'GBK2K-V',
  'GBKp-EUC-H', 'GBKp-EUC-V', 'GBpc-EUC-H', 'GBpc-EUC-V', 'GBT-EUC-H', 'GBT-EUC-V', 'GBT-H', 'GBT-V', 'GBTpc-EUC-H',
  'GBTpc-EUC-V', 'H', 'Hankaku', 'Hiragana', 'HKdla-B5-H', 'HKdla-B5-V', 'HKdlb-B5-H', 'HKdlb-B5-V', 'HKgccs-B5-H',
  'HKgccs-B5-V', 'HKm314-B5-H', 'HKm314-B5-V', 'HKm471-B5-H', 'HKm471-B5-V', 'HKscs-B5-H', 'HKscs-B5-V', 'Katakana',
  'KSC-EUC-H', 'KSC-EUC-V', 'KSC-H', 'KSC-Johab-H', 'KSC-Johab-V', 'KSC-V', 'KSCms-UHC-H', 'KSCms-UHC-HW-H',
  'KSCms-UHC-HW-V', 'KSCms-UHC-V', 'KSCpc-EUC-H', 'KSCpc-EUC-V', 'NWP-H', 'NWP-V', 'RKSJ-H', 'RKSJ-V', 'Roman',
  'UniCNS-UCS2-H', 'UniCNS-UCS2-V', 'UniCNS-UTF16-H', 'UniCNS-UTF16-V', 'UniCNS-UTF32-H', 'UniCNS-UTF32-V', 'UniCNS-UTF8-H',
  'UniCNS-UTF8-V', 'UniGB-UCS2-H', 'UniGB-UCS2-V', 'UniGB-UTF16-H', 'UniGB-UTF16-V', 'UniGB-UTF32-H', 'UniGB-UTF32-V',
  'UniGB-UTF8-H', 'UniGB-UTF8-V', 'UniJIS-UCS2-H', 'UniJIS-UCS2-HW-H', 'UniJIS-UCS2-HW-V', 'UniJIS-UCS2-V', 'UniJIS-UTF16-H',
  'UniJIS-UTF16-V', 'UniJIS-UTF32-H', 'UniJIS-UTF32-V', 'UniJIS-UTF8-H', 'UniJIS-UTF8-V', 'UniJIS2004-UTF16-H',
  'UniJIS2004-UTF16-V', 'UniJIS2004-UTF32-H', 'UniJIS2004-UTF32-V', 'UniJIS2004-UTF8-H', 'UniJIS2004-UTF8-V',
  'UniJISPro-UCS2-HW-V', 'UniJISPro-UCS2-V', 'UniJISPro-UTF8-V', 'UniJISX0213-UTF32-H', 'UniJISX0213-UTF32-V',
  'UniJISX02132004-UTF32-H', 'UniJISX02132004-UTF32-V', 'UniKS-UCS2-H', 'UniKS-UCS2-V', 'UniKS-UTF16-H', 'UniKS-UTF16-V',
  'UniKS-UTF32-H', 'UniKS-UTF32-V', 'UniKS-UTF8-H', 'UniKS-UTF8-V', 'V', 'WP-Symbol',
];

const STANDARD_FONTS: readonly string[] = [
  'FoxitDingbats.pfb', 'FoxitFixed.pfb', 'FoxitFixedBold.pfb', 'FoxitFixedBoldItalic.pfb', 'FoxitFixedItalic.pfb', 'FoxitSerif.pfb',
  'FoxitSerifBold.pfb', 'FoxitSerifBoldItalic.pfb', 'FoxitSerifItalic.pfb', 'FoxitSymbol.pfb', 'LiberationSans-Bold.ttf',
  'LiberationSans-BoldItalic.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-Regular.ttf',
];

// The WebAssembly image and color decoders; their JavaScript fallbacks and QuickJS, pdf.js's script sandbox, are never shipped.
const WASM: readonly string[] = ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm'];

// The images web/pdf_viewer.css names, as web/images/<name>.
const VIEWER_IMAGES: readonly string[] = [
  'altText_add.svg', 'altText_disclaimer.svg', 'altText_done.svg', 'altText_spinner.svg', 'altText_warning.svg', 'checkmark.svg',
  'comment-closeButton.svg', 'comment-popup-editButton.svg', 'cursor-editorFreeHighlight.svg', 'cursor-editorFreeText.svg',
  'cursor-editorInk.svg', 'cursor-editorTextHighlight.svg', 'editor-toolbar-delete.svg', 'editor-toolbar-edit.svg',
  'loading-icon.gif', 'messageBar_closingButton.svg', 'messageBar_info.svg', 'messageBar_warning.svg', 'pages_closeButton.svg',
  'pages_selected.svg', 'pages_viewArrow.svg', 'pages_viewButton.svg', 'toolbarButton-currentOutlineItem.svg',
  'toolbarButton-editorHighlight.svg', 'toolbarButton-menuArrow.svg', 'toolbarButton-pageDown.svg',
  'toolbarButton-viewAttachments.svg', 'toolbarButton-viewLayers.svg', 'toolbarButton-viewOutline.svg',
  'toolbarButton-zoomIn.svg', 'treeitem-collapsed.svg', 'treeitem-expanded.svg',
];

const DIST = 'node_modules/pdfjs-dist';
// pdf.js's own strings, from its repository at the tag pdfjs-dist is built from (resources/pdfjs-l10n/README.md)
const L10N = 'resources/pdfjs-l10n';
const OCTETS = 'application/octet-stream';
const TEXT = 'text/plain; charset=utf-8';
const imageType = (name: string): string => (name.endsWith('.gif') ? 'image/gif' : 'image/svg+xml');

/** Each served name under /pdfjs/, its source relative to the repository, and the Content-Type it is served as. */
export const PDFJS_SOURCES: ReadonlyMap<string, { readonly source: string; readonly contentType: string }> = new Map([
  ['build/pdf.worker.mjs', { source: `${DIST}/build/pdf.worker.min.mjs`, contentType: 'text/javascript; charset=utf-8' }],
  ...CMAPS.map((name) => [`cmaps/${name}.bcmap`, { source: `${DIST}/cmaps/${name}.bcmap`, contentType: OCTETS }] as const),
  ...STANDARD_FONTS.map((name) => [`standard_fonts/${name}`, { source: `${DIST}/standard_fonts/${name}`, contentType: OCTETS }] as const),
  ...WASM.map((name) => [`wasm/${name}`, { source: `${DIST}/wasm/${name}`, contentType: 'application/wasm' }] as const),
  ['iccs/CGATS001Compat-v2-micro.icc', { source: `${DIST}/iccs/CGATS001Compat-v2-micro.icc`, contentType: OCTETS }],
  ['web/pdf_viewer.css', { source: `${DIST}/web/pdf_viewer.css`, contentType: 'text/css; charset=utf-8' }],
  ...VIEWER_IMAGES.map((name) => [`web/images/${name}`, { source: `${DIST}/web/images/${name}`, contentType: imageType(name) }] as const),
  ['locale/locale.json', { source: `${L10N}/locale.json`, contentType: 'application/json; charset=utf-8' }],
  ['locale/en-US/viewer.ftl', { source: `${L10N}/en-US/viewer.ftl`, contentType: TEXT }],
  ['locale/el/viewer.ftl', { source: `${L10N}/el/viewer.ftl`, contentType: TEXT }],
]);

export const PDFJS_FILES: ReadonlyMap<string, string> = new Map([...PDFJS_SOURCES].map(([name, { contentType }]) => [name, contentType]));

// The names of a file no viewer may ship or serve: pdf.js's script sandbox and its QuickJS engine.
export const FORBIDDEN_VIEWER_FILE: RegExp = /sandbox|scripting|quickjs/i;

// the worker script, served with the worker CSP
export const PDFJS_WORKERS: ReadonlySet<string> = new Set(['build/pdf.worker.mjs']);

/** The license files packed beside them under pdfjs/, each with its source; never served. */
export const PDFJS_LICENSES: ReadonlyMap<string, string> = new Map([
  ['LICENSE', `${DIST}/LICENSE`],
  ['cmaps/LICENSE', `${DIST}/cmaps/LICENSE`],
  ['standard_fonts/LICENSE_FOXIT', `${DIST}/standard_fonts/LICENSE_FOXIT`],
  ['standard_fonts/LICENSE_LIBERATION', `${DIST}/standard_fonts/LICENSE_LIBERATION`],
  ['wasm/LICENSE_JBIG2', `${DIST}/wasm/LICENSE_JBIG2`],
  ['wasm/LICENSE_PDFJS_JBIG2', `${DIST}/wasm/LICENSE_PDFJS_JBIG2`],
  ['wasm/LICENSE_OPENJPEG', `${DIST}/wasm/LICENSE_OPENJPEG`],
  ['wasm/LICENSE_PDFJS_OPENJPEG', `${DIST}/wasm/LICENSE_PDFJS_OPENJPEG`],
  ['wasm/LICENSE_QCMS', `${DIST}/wasm/LICENSE_QCMS`],
  ['wasm/LICENSE_PDFJS_QCMS', `${DIST}/wasm/LICENSE_PDFJS_QCMS`],
  ['iccs/LICENSE', `${DIST}/iccs/LICENSE`],
]);
