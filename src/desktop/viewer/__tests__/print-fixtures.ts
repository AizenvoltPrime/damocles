import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
  degrees,
  type EncryptionAlgorithm,
  type PDFFont,
  type PDFObject,
  type PDFPage,
  type PDFTextField,
} from '@cantoo/pdf-lib';

// The print PDFs, generated with pdf-lib, and the walk that checks a print copy holds nothing but drawn pages, for the clean
// copy's unit tests and the desktop suite's print specs.

export const LIBERATION_SANS = join(import.meta.dirname, '..', '..', '..', '..', 'node_modules', 'pdfjs-dist', 'standard_fonts', 'LiberationSans-Regular.ttf');
export const liberationSans = (): Uint8Array => new Uint8Array(readFileSync(LIBERATION_SANS));

export const PRINT_TENANT_FIELD = 'Tenant name';
export const PRINT_CITY_FIELD = 'City';
export const PRINT_GREEK_VALUE = 'Νίκος Παπαδόπουλος';
export const PRINT_LATIN_VALUE = 'Athens Road';
// Text each part of print.pdf draws, so a copy's text says which parts it kept.
export const PRINT_BODY = ['PAGE-ONE-BODY', 'PAGE-TWO-BODY'] as const;
export const PRINT_KEPT = ['PRINTED-NOTE', 'ATTACHMENT-ICON'] as const;
export const PRINT_DROPPED = ['HIDDEN-FIELD', 'SCREEN-FIELD', 'HIDDEN-NOTE', 'SCREEN-NOTE'] as const;
export const PRINT_SCRIPT = 'app.alert("PRINT-SCRIPT-RAN")';
/** A line of page 2's optional content: its text, whether it prints, and where it starts (PDF user space). */
export interface PrintLayer {
  readonly text: string;
  readonly prints: boolean;
  readonly at: readonly [number, number];
}
// Draft: on in /D, PrintState OFF, listed for the Print event; Notes: off in /D, PrintState ON, listed; Stamp: off in /D,
// PrintState ON, not listed; Sticky: on in /D, PrintState OFF, not listed. Then memberships, a form, hidden text before
// visible text in one text object, and an annotation, all in Draft.
export const PRINT_LAYERS: readonly PrintLayer[] = [
  { text: 'DRAFT-LAYER', prints: false, at: [40, 230] },
  { text: 'NOTES-LAYER', prints: true, at: [40, 216] },
  { text: 'STAMP-LAYER', prints: false, at: [40, 202] },
  { text: 'STICKY-LAYER', prints: true, at: [40, 188] },
  { text: 'ALL-ON-LAYER', prints: false, at: [40, 174] },
  { text: 'ANY-ON-LAYER', prints: true, at: [40, 160] },
  { text: 'WITHOUT-DRAFT', prints: true, at: [40, 146] },
  { text: 'OR-LAYER', prints: false, at: [40, 132] },
  { text: 'DRAFT-FORM', prints: false, at: [40, 118] },
  { text: 'HIDDEN-PREFIX', prints: false, at: [40, 100] },
  { text: 'DRAFT-NOTE', prints: false, at: [202, 44] },
];
// shown right after HIDDEN-PREFIX in the same text object
export const PRINT_AFTER_HIDDEN = 'AFTER-TEXT';

// Each page's boxes and rotation as the source sets them; page 2 has no CropBox, so its crop is its media.
export const PRINT_PAGE_GEOMETRY = [
  { mediaBox: [0, 0, 612, 792], cropBox: [36, 36, 576, 756], rotate: 90 },
  { mediaBox: [10, 20, 410, 320], cropBox: [10, 20, 410, 320], rotate: 0 },
] as const;

// ISO 32000 12.5.3 annotation flags
const HIDDEN = 2;
const PRINT = 4;

const javaScript = (doc: PDFDocument): PDFDict => doc.context.obj({ S: 'JavaScript', JS: PDFString.of(PRINT_SCRIPT) });
const helvetica = (doc: PDFDocument): PDFDict => doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });

/** A form XObject that writes `text` in Helvetica within `bbox`, for an annotation's /AP /N. */
function appearance(doc: PDFDocument, text: string, bbox: readonly [number, number, number, number]): PDFRef {
  const ctx = doc.context;
  const font = ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });
  return ctx.register(ctx.stream(`BT /Helv 8 Tf 2 4 Td (${text}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [...bbox], Resources: { Font: { Helv: font } } }));
}

function annotation(doc: PDFDocument, page: PDFPage, entries: Record<string, unknown>): PDFRef {
  const ref = doc.context.register(doc.context.obj({ Type: 'Annot', P: page.ref, ...entries } as never));
  page.node.addAnnot(ref);
  return ref;
}

function textField(doc: PDFDocument, page: PDFPage, font: PDFFont, name: string, [x, y, right, top]: readonly [number, number, number, number], value?: string): PDFTextField {
  const field = doc.getForm().createTextField(name);
  if (value !== undefined) field.setText(value);
  field.addToPage(page, { x, y, width: right - x, height: top - y, font });
  return field;
}

function widgetFlags(field: PDFTextField, flags: number): void {
  for (const widget of field.acroField.getWidgets()) widget.dict.set(PDFName.of('F'), PDFNumber.of(flags));
}

/** Names each field's one widget through a tagged structure tree, since pdf.js labels an input with its /Alt. */
function tagFields(doc: PDFDocument, page: PDFPage, fields: readonly PDFTextField[]): void {
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  const documentRef = ctx.nextRef();
  const elements = fields.map((field, index) => {
    const widget = field.acroField.getWidgets()[0]!;
    widget.dict.set(PDFName.of('StructParent'), PDFNumber.of(index));
    return ctx.register(ctx.obj({ Type: 'StructElem', S: 'Form', P: documentRef, Alt: PDFString.of(field.getName()), K: [ctx.obj({ Type: 'OBJR', Obj: ctx.getObjectRef(widget.dict)!, Pg: page.ref })] }));
  });
  ctx.assign(documentRef, ctx.obj({ Type: 'StructElem', S: 'Document', P: rootRef, K: elements }));
  ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: documentRef, ParentTree: ctx.obj({ Nums: elements.flatMap((element, index) => [PDFNumber.of(index), element]) }), ParentTreeNextKey: elements.length }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }));
}

/**
 * print.pdf: everything a print copy must not hold (JavaScript in /OpenAction, the catalog's and a page's /AA, /Names with
 * JavaScript and an embedded file, an /AcroForm with XFA, a field's /AA, a file attachment, a link, and a form XObject whose
 * dictionary reaches an action and an annotation through keys no renderer reads); a rotated page with a CropBox; a page whose
 * MediaBox is off the origin; empty "Tenant name" and "City" fields; a hidden and a non-printing field; printable, hidden and
 * non-printing annotations; optional content with "Draft" off when printing and "Notes" off on screen but on when printing.
 */
export async function printPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const first = doc.addPage([612, 792]);
  first.setCropBox(36, 36, 540, 720);
  first.setRotation(degrees(90));
  first.drawText(PRINT_BODY[0], { x: 72, y: 700, size: 14, font });
  const second = doc.addPage([400, 300]);
  second.setMediaBox(10, 20, 400, 300);
  second.drawText(PRINT_BODY[1], { x: 40, y: 250, size: 14, font });

  const tenant = textField(doc, first, font, PRINT_TENANT_FIELD, [72, 600, 332, 624]);
  const city = textField(doc, first, font, PRINT_CITY_FIELD, [72, 560, 332, 584]);
  widgetFlags(textField(doc, first, font, 'Hidden field', [72, 520, 332, 544], PRINT_DROPPED[0]), HIDDEN | PRINT);
  widgetFlags(textField(doc, first, font, 'Screen field', [72, 480, 332, 504], PRINT_DROPPED[1]), 0);
  tenant.acroField.dict.set(PDFName.of('AA'), ctx.obj({ K: javaScript(doc), F: javaScript(doc) }));
  tagFields(doc, first, [tenant, city]);

  // printed: its appearance is half the rect's size each way, so only 12.5.5's mapping fills the rect
  annotation(doc, first, { Subtype: 'Square', Rect: [100, 300, 300, 340], F: PRINT, AP: { N: appearance(doc, PRINT_KEPT[0], [0, 0, 100, 20]) } });
  annotation(doc, first, { Subtype: 'Square', Rect: [100, 260, 300, 300], F: HIDDEN | PRINT, AP: { N: appearance(doc, PRINT_DROPPED[2], [0, 0, 200, 40]) } });
  annotation(doc, first, { Subtype: 'Text', Rect: [100, 220, 300, 260], F: 0, AP: { N: appearance(doc, PRINT_DROPPED[3], [0, 0, 200, 40]) } });
  const file = ctx.register(ctx.stream('secret attachment', { Type: 'EmbeddedFile' }));
  const fileSpec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of('secret.txt'), UF: PDFString.of('secret.txt'), EF: { F: file } }));
  annotation(doc, first, { Subtype: 'FileAttachment', Rect: [400, 300, 500, 340], F: PRINT, FS: fileSpec, AP: { N: appearance(doc, PRINT_KEPT[1], [0, 0, 100, 40]) } });
  annotation(doc, first, { Subtype: 'Link', Rect: [72, 650, 300, 670], F: PRINT, A: ctx.obj({ S: 'URI', URI: PDFString.of('https://example.com/print') }), AA: ctx.obj({ E: javaScript(doc) }) });

  const stray = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 1, 1], A: javaScript(doc) }));
  const sneaky = ctx.register(ctx.stream('', {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], AA: ctx.obj({ O: javaScript(doc) }), Extra: javaScript(doc), Friend: stray, Attached: fileSpec,
    Names: ctx.obj({ JavaScript: ctx.obj({ Names: [PDFString.of('x'), javaScript(doc)] }) }),
  }));
  first.node.setXObject(PDFName.of('Sneaky'), sneaky);
  const firstResources = first.node.normalizedEntries().Resources;
  firstResources.set(PDFName.of('AA'), ctx.obj({ O: javaScript(doc) }));
  firstResources.set(PDFName.of('Names'), ctx.obj({ JavaScript: ctx.obj({ Names: [PDFString.of('y'), javaScript(doc)] }) }));
  first.node.addContentStream(ctx.register(ctx.stream('q /Sneaky Do Q')));

  // groups as ISO 32000-1 8.11.4.4 prints them: /D's states, then the Print event's usage application where it lists one
  const draft = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Draft'), Usage: { View: { ViewState: 'ON' }, Print: { PrintState: 'OFF' } } }));
  const notes = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Notes'), Usage: { View: { ViewState: 'OFF' }, Print: { PrintState: 'ON' } } }));
  const stamp = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Stamp'), Usage: { Print: { PrintState: 'ON' } } }));
  const sticky = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Sticky'), Usage: { Print: { PrintState: 'OFF' } } }));
  const memberships = {
    Draft: draft, Notes: notes, Stamp: stamp, Sticky: sticky,
    AllOn: ctx.obj({ Type: 'OCMD', OCGs: [draft, notes], P: 'AllOn' }),
    AnyOn: ctx.register(ctx.obj({ Type: 'OCMD', OCGs: [draft, notes], P: 'AnyOn' })),
    NotDraft: ctx.register(ctx.obj({ Type: 'OCMD', OCGs: draft, VE: [PDFName.of('Not'), draft] })),
    DraftOrStamp: ctx.register(ctx.obj({ Type: 'OCMD', VE: [PDFName.of('Or'), draft, stamp] })),
  };
  const [, , , , , , , , form, prefix, note] = PRINT_LAYERS;
  const draftForm = ctx.register(ctx.stream(`BT /F1 10 Tf ${form!.at.join(' ')} Td (${form!.text}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 420, 330], OC: draft, Resources: { Font: { F1: helvetica(doc) } } }));
  const resources = second.node.normalizedEntries().Resources;
  resources.set(PDFName.of('Properties'), ctx.obj(memberships));
  const fonts = resources.lookup(PDFName.of('Font'), PDFDict);
  fonts.set(PDFName.of('F1'), helvetica(doc));
  fonts.set(PDFName.of('F2'), ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Times-Roman', Encoding: 'WinAnsiEncoding' }));
  second.node.setXObject(PDFName.of('DraftForm'), draftForm);
  const groupOf = ['Draft', 'Notes', 'Stamp', 'Sticky', 'AllOn', 'AnyOn', 'NotDraft', 'DraftOrStamp'];
  second.node.addContentStream(ctx.register(ctx.stream([
    ...groupOf.map((group, index) => `/OC /${group} BDC BT /F1 10 Tf ${PRINT_LAYERS[index]!.at.join(' ')} Td (${PRINT_LAYERS[index]!.text}) Tj ET EMC`),
    'q /DraftForm Do Q',
    // hidden text, then visible text in the same text object, which must stay where it was
    `BT /F1 10 Tf ${prefix!.at.join(' ')} Td /OC /Draft BDC (${prefix!.text}) Tj EMC /F2 10 Tf (${PRINT_AFTER_HIDDEN}) Tj ET`,
  ].join('\n'))));
  annotation(doc, second, { Subtype: 'Square', Rect: [note!.at[0] - 2, note!.at[1] - 4, note!.at[0] + 98, note!.at[1] + 16], F: PRINT, OC: draft, AP: { N: appearance(doc, note!.text, [0, 0, 100, 20]) } });
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({
    OCGs: [draft, notes, stamp, sticky],
    D: { BaseState: 'ON', OFF: [notes, stamp], AS: [{ Event: 'Print', Category: ['Print'], OCGs: [draft, notes] }] },
  }));

  first.node.set(PDFName.of('AA'), ctx.obj({ O: javaScript(doc) }));
  doc.catalog.set(PDFName.of('OpenAction'), javaScript(doc));
  doc.catalog.set(PDFName.of('AA'), ctx.obj({ WC: javaScript(doc) }));
  doc.catalog.set(PDFName.of('Names'), ctx.obj({
    JavaScript: ctx.obj({ Names: [PDFString.of('init'), javaScript(doc)] }),
    EmbeddedFiles: ctx.obj({ Names: [PDFString.of('secret.txt'), fileSpec] }),
  }));
  const acroForm = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
  // pdf.js saves XFA only in its array form; it throws on a filled field of a PDF whose /XFA is one stream
  acroForm.set(PDFName.of('XFA'), ctx.obj([PDFString.of('preamble'), ctx.register(ctx.stream('<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">')), PDFString.of('datasets'), ctx.register(ctx.stream('<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"/>')), PDFString.of('postamble'), ctx.register(ctx.stream('</xdp:xdp>'))]));
  return doc.save({ updateFieldAppearances: false });
}

export const NEED_APPEARANCES_FIELD = 'Tenant name';
export const NEED_APPEARANCES_VALUE = 'Jane NeedAppearance';
export const NEED_APPEARANCES_TYPED_FIELD = 'Unit';
export const NEED_APPEARANCES_TYPED = 'Flat 3';
// the held value's field auto-sizes (/DA size 0); the typed one is 12 and centred (/Q 1)
export const NEED_APPEARANCES_TYPED_SIZE = 12;

/** need-appearances.pdf: /NeedAppearances true, "Tenant name" holding a value with no appearance, and an empty "Unit". */
export async function needAppearancesPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText('Need appearances', { x: 72, y: 700, size: 14, font });
  const tenant = textField(doc, page, font, NEED_APPEARANCES_FIELD, [72, 600, 332, 624]);
  const unit = textField(doc, page, font, NEED_APPEARANCES_TYPED_FIELD, [72, 560, 332, 584]);
  tenant.acroField.dict.set(PDFName.of('V'), PDFString.of(NEED_APPEARANCES_VALUE));
  tenant.acroField.dict.set(PDFName.of('DA'), PDFString.of('/Helv 0 Tf 0 g'));
  unit.acroField.dict.set(PDFName.of('DA'), PDFString.of(`/Helv ${NEED_APPEARANCES_TYPED_SIZE} Tf 0 g`));
  unit.acroField.dict.set(PDFName.of('Q'), PDFNumber.of(1));
  for (const widget of [...tenant.acroField.getWidgets(), ...unit.acroField.getWidgets()]) widget.dict.delete(PDFName.of('AP'));
  tagFields(doc, page, [tenant, unit]);
  doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict).set(PDFName.of('NeedAppearances'), PDFBool.True);
  return doc.save({ updateFieldAppearances: false });
}

export const LOCKED_USER_PASSWORD = 'Damocles-Print-User-3e9a';
export const LOCKED_TEXT = 'LOCKED-BODY';

/** locked.pdf: one page with LOCKED_TEXT and an empty "Tenant name", encrypted with `algorithm` and LOCKED_USER_PASSWORD. */
export async function lockedPdf(algorithm: EncryptionAlgorithm, { userPassword = LOCKED_USER_PASSWORD, printing = 'highResolution' as boolean | 'lowResolution' | 'highResolution' } = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText(LOCKED_TEXT, { x: 72, y: 700, size: 14, font });
  tagFields(doc, page, [textField(doc, page, font, PRINT_TENANT_FIELD, [72, 600, 332, 624])]);
  doc.encrypt({ algorithm, allowWeakCryptography: true, userPassword, ownerPassword: 'Damocles-Print-Owner-71b2', permissions: { printing, copying: false, fillingForms: true } });
  return doc.save({ updateFieldAppearances: false });
}

const FORBIDDEN_KEYS = ['OpenAction', 'AA', 'A', 'Names', 'AcroForm', 'XFA', 'EmbeddedFiles', 'EF', 'FS', 'JS', 'JavaScript', 'URI', 'Annots', 'OC', 'OCProperties'];
const FORBIDDEN_TYPES = ['Annot', 'Action', 'Filespec', 'EmbeddedFile', 'OCG', 'OCMD'];
const ANNOTATION_SUBTYPES = ['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'Popup', 'FileAttachment', 'Sound', 'Movie', 'Widget', 'Screen', 'PrinterMark', 'TrapNet', 'Watermark', '3D', 'Redact', 'RichMedia', 'Projection'];
const ACTION_KINDS = ['JavaScript', 'URI', 'Launch', 'SubmitForm', 'ImportData', 'ResetForm', 'GoTo', 'GoToR', 'GoToE', 'GoTo3DView', 'Rendition', 'Sound', 'Movie', 'Hide', 'Named', 'SetOCGState', 'Trans', 'Thread', 'RichMediaExecute'];

const nameOf = (value: PDFObject | undefined): string | undefined => (value instanceof PDFName ? value.decodeText() : undefined);

/**
 * What `bytes` holds beyond drawn pages, each as `object number: what`: a forbidden key (/OpenAction, /AA, /A, /Names,
 * /AcroForm, XFA, /EmbeddedFiles, a file specification, /JS, /URI, /Annots), an annotation, an action or an embedded file.
 * Walks every indirect object, reachable or not, every dictionary and array inside it, and the trailer.
 */
export async function forbiddenIn(bytes: Uint8Array, password?: string): Promise<string[]> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false, ...(password === undefined ? {} : { password }) });
  const found: string[] = [];
  const walk = (at: string, value: PDFObject): void => {
    const dict = value instanceof PDFStream ? value.dict : value instanceof PDFDict ? value : undefined;
    if (dict) {
      for (const [key, inner] of dict.entries()) {
        if (FORBIDDEN_KEYS.includes(key.decodeText())) found.push(`${at}: /${key.decodeText()}`);
        walk(at, inner);
      }
      const type = nameOf(dict.get(PDFName.of('Type')));
      if (type !== undefined && FORBIDDEN_TYPES.includes(type)) found.push(`${at}: /Type /${type}`);
      const subtype = nameOf(dict.get(PDFName.of('Subtype')));
      if (subtype !== undefined && ANNOTATION_SUBTYPES.includes(subtype) && dict.has(PDFName.of('Rect'))) found.push(`${at}: annotation /${subtype}`);
      const kind = nameOf(dict.get(PDFName.of('S')));
      if (kind !== undefined && ACTION_KINDS.includes(kind)) found.push(`${at}: action /${kind}`);
    } else if (value instanceof PDFArray) {
      for (const inner of value.asArray()) walk(at, inner);
    }
  };
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) walk(`${ref.objectNumber}`, object);
  const { Root, Info, Encrypt } = doc.context.trailerInfo;
  for (const [key, value] of Object.entries({ Root, Info, Encrypt })) if (value !== undefined && !(value instanceof PDFRef)) walk(`trailer ${key}`, value);
  return found;
}

/** The decoded content of every stream `doc` holds, to find one stream's exact bytes among them. */
export function streamContents(doc: PDFDocument): string[] {
  return doc.context.enumerateIndirectObjects().flatMap(([, object]) => (object instanceof PDFStream ? [decodedContent(object)] : []));
}

export function decodedContent(stream: PDFStream): string {
  return Buffer.from(stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents()).toString('latin1');
}

/** How many dark pixels page `pageNumber` of `bytes` paints in `box` (PDF user space), rendered by unpdf's pdf.js at 2x. */
export async function inkIn(bytes: Uint8Array, pageNumber: number, box: readonly [number, number, number, number], password?: string): Promise<number> {
  const pdf = await getDocumentProxy(bytes.slice(), password === undefined ? {} : { password });
  const scale = 2;
  const viewport = (await pdf.getPage(pageNumber)).getViewport({ scale });
  const png = await renderPageAsImage(pdf, pageNumber, { scale, canvasImport: () => import('@napi-rs/canvas') });
  const image = await loadImage(Buffer.from(png));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const [ax, ay] = viewport.convertToViewportPoint(box[0], box[1]) as [number, number];
  const [bx, by] = viewport.convertToViewportPoint(box[2], box[3]) as [number, number];
  const [x, y] = [Math.floor(Math.min(ax, bx)), Math.floor(Math.min(ay, by))];
  const pixels = context.getImageData(x, y, Math.ceil(Math.max(ax, bx)) - x, Math.ceil(Math.max(ay, by)) - y).data;
  let dark = 0;
  for (let at = 0; at < pixels.length; at += 4) if (pixels[at + 3]! > 0 && pixels[at]! + pixels[at + 1]! + pixels[at + 2]! < 3 * 128) dark += 1;
  return dark;
}

/** The box a 10-point line of `layer` paints in, for inkIn. */
export const layerBox = (layer: PrintLayer): [number, number, number, number] => [layer.at[0], layer.at[1] - 2, layer.at[0] + 60, layer.at[1] + 7];

// Content streams print.pdf's sibling holds: a soft mask group with a hidden run, a soft mask group hidden by its /OC, and a
// Type 3 glyph with a hidden run. Each marks its hidden path with numbers found nowhere else.
export const MASK_HIDDEN_RUN = '11 22 33 44 re';
export const MASK_HIDDEN_GROUP = '55 66 77 88 re';
export const GLYPH_HIDDEN_RUN = '12 34 56 78 re';

/** masks-and-glyphs.pdf: one page drawing through two soft masks and a Type 3 font, each holding content of a print-off group. */
export async function masksAndGlyphsPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage([400, 300]);
  const draft = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Draft'), Usage: { Print: { PrintState: 'OFF' } } }));
  const properties = ctx.obj({ Draft: draft });
  const group = (content: string, extra: Record<string, unknown> = {}): PDFRef => ctx.register(ctx.stream(content, {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 300], Group: { S: 'Transparency', CS: 'DeviceGray' }, Resources: { Properties: properties }, ...extra,
  } as never));
  const runMask = group(`/OC /Draft BDC 1 g ${MASK_HIDDEN_RUN} f EMC 1 g 0 0 400 300 re f`);
  const hiddenMask = group(`1 g ${MASK_HIDDEN_GROUP} f`, { OC: draft });
  const glyph = ctx.register(ctx.stream(`1000 0 d0 /OC /Draft BDC ${GLYPH_HIDDEN_RUN} f EMC 0 0 500 500 re f`));
  const type3 = ctx.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], CharProcs: { a: glyph },
    Encoding: { Type: 'Encoding', Differences: [97, PDFName.of('a')] }, FirstChar: 97, LastChar: 97, Widths: [1000], Resources: { Properties: properties },
  });
  const resources = page.node.normalizedEntries().Resources;
  resources.set(PDFName.of('ExtGState'), ctx.obj({
    Run: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: runMask } },
    Hidden: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: hiddenMask } },
  }));
  resources.lookup(PDFName.of('Font'), PDFDict).set(PDFName.of('T3'), type3);
  page.node.addContentStream(ctx.register(ctx.stream('q /Run gs 0 g 0 0 200 200 re f Q q /Hidden gs 0 g 200 0 200 200 re f Q BT /T3 12 Tf 100 250 Td (a) Tj ET')));
  doc.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [draft], D: { BaseState: 'ON', AS: [{ Event: 'Print', Category: ['Print'], OCGs: [draft] }] } }));
  return doc.save({ updateFieldAppearances: false });
}
