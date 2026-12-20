import fontkit from '@cantoo/fontkit';
import {
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObjectCopier,
  PDFOperator,
  PDFOptionList,
  PDFPage,
  PDFPageLeaf,
  PDFRadioGroup,
  PDFRef,
  PDFStream,
  PDFTextField,
  concatTransformationMatrix,
  degrees,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFContext,
  type PDFField,
  type PDFFont,
  type PDFObject,
} from '@cantoo/pdf-lib';
import { bakeOptionalContent, hiddenByOc, printVisibility, type PrintsGroup } from './optional-content';

/** Why a print copy could not be built, other than a file pdf-lib cannot read. */
export type CleanCopyFailureReason = 'missing-glyph' | 'print-forbidden';

export class CleanCopyFailure extends Error {
  readonly reason: CleanCopyFailureReason;

  constructor(reason: CleanCopyFailureReason) {
    super(reason);
    this.reason = reason;
    this.name = 'CleanCopyFailure';
  }
}

export interface CleanCopyOptions {
  // the user password pdf.js opened the document with; its saved bytes keep the source's encryption
  readonly password?: string | undefined;
  // Liberation Sans, read only when a field needs an appearance pdf.js did not write
  readonly font: () => Promise<Uint8Array>;
  readonly onPage: (done: number, total: number) => void;
  readonly signal: AbortSignal;
}

// ISO 32000-1 12.5.3 annotation flags and 7.6.3.2 permission bits
const HIDDEN = 2;
const PRINT = 4;
const MAY_PRINT = 1 << 2;
const MAY_MODIFY = 1 << 3;
const MAY_COPY = 1 << 4;
const MAY_ANNOTATE = 1 << 5;
const MAY_FILL = 1 << 8;
const MAY_EXTRACT = 1 << 9;
const MAY_ASSEMBLE = 1 << 10;
const MAY_PRINT_HIGH = 1 << 11;

// A copied page keeps only what draws it: its content, the resources the content names, and its boxes and turn.
const PAGE_KEYS: ReadonlySet<string> = new Set(['Type', 'Parent', 'Contents', 'Resources', 'MediaBox', 'CropBox', 'Rotate']);
// What no drawn content needs and a print copy never holds, wherever the copied resources reach it.
// Optional content is baked in before the copy, since Chromium's print path drops /OCProperties and would print every group.
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['OpenAction', 'AA', 'A', 'Names', 'Dests', 'AcroForm', 'XFA', 'EmbeddedFiles', 'EF', 'FS', 'JS', 'JavaScript', 'URI', 'Annots', 'OC', 'OCProperties']);
const FORBIDDEN_TYPES: ReadonlySet<string> = new Set(['Annot', 'Action', 'Filespec', 'EmbeddedFile', 'Catalog', 'Pages', 'Page', 'Sig', 'OCG', 'OCMD']);
const ACTION_KINDS: ReadonlySet<string> = new Set(['JavaScript', 'URI', 'Launch', 'SubmitForm', 'ImportData', 'ResetForm', 'GoTo', 'GoToR', 'GoToE', 'GoTo3DView', 'Rendition', 'Sound', 'Movie', 'Hide', 'Named', 'SetOCGState', 'Trans', 'Thread', 'RichMediaExecute']);
const ANNOTATION_SUBTYPES: ReadonlySet<string> = new Set(['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'Popup', 'FileAttachment', 'Sound', 'Movie', 'Widget', 'Screen', 'PrinterMark', 'TrapNet', 'Watermark', '3D', 'Redact', 'RichMedia', 'Projection']);

const nameOf = (value: PDFObject | undefined): string | undefined => (value instanceof PDFName ? value.decodeText() : undefined);
const dictOf = (value: PDFObject | undefined): PDFDict | undefined => (value instanceof PDFStream ? value.dict : value instanceof PDFDict ? value : undefined);

function numbers(context: PDFContext, value: PDFObject | undefined, count: number): number[] | undefined {
  const array = context.lookup(value);
  if (!(array instanceof PDFArray) || array.size() !== count) return undefined;
  const result = array.asArray().map((item) => context.lookup(item));
  return result.every((item) => item instanceof PDFNumber) ? result.map((item) => (item as PDFNumber).asNumber()) : undefined;
}

const normalized = ([x0, y0, x1, y1]: readonly number[]): [number, number, number, number] => [Math.min(x0!, x1!), Math.min(y0!, y1!), Math.max(x0!, x1!), Math.max(y0!, y1!)];

/**
 * The source's encryption: undefined when it has none; bits undefined when its /P is no number, which pdf.js reads as no
 * restriction too, so the view and the copy agree on whether it prints.
 */
function encryptionOf(doc: PDFDocument): { readonly bits: number | undefined; readonly revision: number } | undefined {
  const encrypt = doc.context.lookup(doc.context.trailerInfo.Encrypt);
  if (!(encrypt instanceof PDFDict)) return undefined;
  const bits = encrypt.lookupMaybe(PDFName.of('P'), PDFNumber)?.asNumber();
  return { bits, revision: encrypt.lookupMaybe(PDFName.of('R'), PDFNumber)?.asNumber() ?? 2 };
}

/** The normal appearance a widget or annotation shows now: its /AP /N stream, or the /AS state of it. */
function normalAppearance(context: PDFContext, annotation: PDFDict): PDFRef | undefined {
  const normal = annotation.lookupMaybe(PDFName.of('AP'), PDFDict)?.get(PDFName.of('N'));
  if (!(normal instanceof PDFRef)) return undefined;
  const target = context.lookup(normal);
  if (target instanceof PDFStream) return normal;
  if (!(target instanceof PDFDict)) return undefined;
  const state = annotation.lookupMaybe(PDFName.of('AS'), PDFName);
  const chosen = state === undefined ? undefined : target.get(state);
  return chosen instanceof PDFRef && context.lookup(chosen) instanceof PDFStream ? chosen : undefined;
}

function annotationsOf(page: PDFPage): PDFDict[] {
  const annots = page.node.Annots();
  if (!annots) return [];
  return annots.asArray().map((item) => page.doc.context.lookup(item)).filter((item): item is PDFDict => item instanceof PDFDict);
}

/** The text a field shows; undefined for a field that shows none. */
function shownText(field: PDFField): string | undefined {
  if (field instanceof PDFTextField) return field.getText() || undefined;
  if (field instanceof PDFDropdown || field instanceof PDFOptionList) return field.getSelected().join('\n') || undefined;
  return undefined;
}

const isOn = (field: PDFField): boolean => (field instanceof PDFCheckBox ? field.isChecked() : field instanceof PDFRadioGroup && field.getSelected() !== undefined);

function drawsEveryCharacter(font: PDFFont, text: string): boolean {
  const characters = new Set(font.getCharacterSet());
  return [...text].every((char) => char.codePointAt(0)! < 0x20 || characters.has(char.codePointAt(0)!));
}

/**
 * Gives a field that holds a value an appearance where its widget has none: pdf.js's save writes none for a value its field's
 * font cannot encode, nor for any field under /NeedAppearances. Every appearance pdf.js wrote stays as it is.
 */
async function drawMissingAppearances(doc: PDFDocument, readFont: () => Promise<Uint8Array>): Promise<void> {
  const context = doc.context;
  const bare = new Set(doc.getPages().flatMap(annotationsOf).filter((annotation) => nameOf(annotation.get(PDFName.of('Subtype'))) === 'Widget' && normalAppearance(context, annotation) === undefined));
  if (bare.size === 0) return;
  let font: PDFFont | undefined;
  for (const field of doc.getForm().getFields()) {
    const widgets = field.acroField.getWidgets();
    if (!widgets.some((widget) => bare.has(widget.dict))) continue;
    const text = shownText(field);
    if (text === undefined && !isOn(field)) continue;
    // a widget pdf.js drew keeps pdf.js's stream; pdf-lib rewrites an /AP dictionary in place, so a copy of it is kept
    const drawn = widgets.filter((widget) => !bare.has(widget.dict)).map((widget) => [widget.dict, widget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.clone()] as const);
    if (text === undefined) {
      (field as PDFCheckBox | PDFRadioGroup).updateAppearances();
    } else {
      if (font === undefined) {
        doc.registerFontkit(fontkit);
        font = await doc.embedFont(await readFont(), { subset: true });
      }
      if (!drawsEveryCharacter(font, text)) throw new CleanCopyFailure('missing-glyph');
      (field as PDFTextField | PDFDropdown | PDFOptionList).updateAppearances(font);
    }
    for (const [dict, appearance] of drawn) if (appearance !== undefined) dict.set(PDFName.of('AP'), appearance);
  }
  // pdf-lib writes an embedded font's objects only at save, which the source never reaches; a subset takes every glyph first
  await font?.embed();
}

/**
 * Draws each printable annotation's normal appearance into its page, fitted to its /Rect as ISO 32000-1 12.5.5 maps it; one
 * whose /OC hides it when printing is left out.
 */
function drawPrintableAnnotations(page: PDFPage, prints: PrintsGroup): void {
  const context = page.doc.context;
  // wraps the page's own content in q and Q, so a top-level cm or clip it ends with (Skia's and Chrome's flip) moves nothing drawn here
  page.node.normalize();
  const operators: PDFOperator[] = [];
  for (const annotation of annotationsOf(page)) {
    const flags = annotation.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
    if ((flags & PRINT) === 0 || (flags & HIDDEN) !== 0 || hiddenByOc(annotation, prints)) continue;
    const appearance = normalAppearance(context, annotation);
    const rect = numbers(context, annotation.get(PDFName.of('Rect')), 4);
    if (appearance === undefined || rect === undefined) continue;
    const form = (context.lookup(appearance) as PDFStream).dict;
    const bbox = numbers(context, form.get(PDFName.of('BBox')), 4);
    if (bbox === undefined) continue;
    const [a, b, c, d, e, f] = numbers(context, form.get(PDFName.of('Matrix')), 6) ?? [1, 0, 0, 1, 0, 0];
    const corners = [[bbox[0]!, bbox[1]!], [bbox[2]!, bbox[1]!], [bbox[0]!, bbox[3]!], [bbox[2]!, bbox[3]!]].map(([x, y]) => [a! * x! + c! * y! + e!, b! * x! + d! * y! + f!] as const);
    const [tx0, ty0, tx1, ty1] = normalized([Math.min(...corners.map(([x]) => x)), Math.min(...corners.map(([, y]) => y)), Math.max(...corners.map(([x]) => x)), Math.max(...corners.map(([, y]) => y))]);
    const [rx0, ry0, rx1, ry1] = normalized(rect);
    if (tx1 - tx0 <= 0 || ty1 - ty0 <= 0) continue;
    const sx = (rx1 - rx0) / (tx1 - tx0);
    const sy = (ry1 - ry0) / (ty1 - ty0);
    const name = page.node.newXObject('Annot', appearance);
    operators.push(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, rx0 - tx0 * sx, ry0 - ty0 * sy), drawObject(name), popGraphicsState());
  }
  if (operators.length > 0) page.pushOperators(...operators);
}

/** Removes, from everything `root` reaches, each forbidden key and each reference to an action, annotation, file or page. */
function scrub(context: PDFContext, root: PDFObject): void {
  const forbidden = (value: PDFObject): boolean => {
    const dict = dictOf(value);
    if (!dict) return false;
    const type = nameOf(dict.get(PDFName.of('Type')));
    const subtype = nameOf(dict.get(PDFName.of('Subtype')));
    const kind = nameOf(dict.get(PDFName.of('S')));
    return (type !== undefined && FORBIDDEN_TYPES.has(type)) || (kind !== undefined && ACTION_KINDS.has(kind)) || dict.has(PDFName.of('JS'))
      || (subtype !== undefined && ANNOTATION_SUBTYPES.has(subtype) && dict.has(PDFName.of('Rect')));
  };
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = [root];
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if (seen.has(value)) continue;
    seen.add(value);
    const dict = dictOf(value);
    if (dict) {
      for (const [key, inner] of dict.entries()) {
        const target = context.lookup(inner);
        if (FORBIDDEN_KEYS.has(key.decodeText()) || (target !== undefined && forbidden(target))) dict.delete(key);
        else if (target !== undefined) pending.push(target);
      }
    } else if (value instanceof PDFArray) {
      value.asArray().forEach((inner, index) => {
        const target = context.lookup(inner);
        if (target !== undefined && forbidden(target)) value.set(index, PDFNull);
        else if (target !== undefined) pending.push(target);
      });
    }
  }
}

/** Deletes every object the copy's trailer does not reach, since pdf-lib saves every object its context holds. */
function dropUnreachable(context: PDFContext): void {
  const reached = new Set<PDFRef>();
  const pending: PDFObject[] = [context.trailerInfo.Root, context.trailerInfo.Info].filter((value): value is PDFObject => value !== undefined);
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if (value instanceof PDFRef) {
      if (reached.has(value)) continue;
      reached.add(value);
      const target = context.lookup(value);
      if (target !== undefined) pending.push(target);
    } else if (dictOf(value)) {
      pending.push(...dictOf(value)!.values());
    } else if (value instanceof PDFArray) {
      pending.push(...value.asArray());
    }
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!reached.has(ref)) context.delete(ref);
}

const nextTask = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });

function randomPassword(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A copy of pdf.js's saved bytes holding only each page's drawn content, the filled fields and the printable annotations: one
 * page per source page with its MediaBox, CropBox and rotation, and no action, script, form, link, attachment or annotation.
 */
export async function buildCleanPrintCopy(saved: Uint8Array, options: CleanCopyOptions): Promise<Uint8Array> {
  const { signal } = options;
  // the encryption dictionary is gone from a document pdf-lib decrypted, so the permissions come from a parse that keeps it
  const plain = await PDFDocument.load(saved, { updateMetadata: false, ignoreEncryption: true });
  const encryption = encryptionOf(plain);
  const source = encryption === undefined ? plain : await PDFDocument.load(saved, { updateMetadata: false, password: options.password ?? '' });
  const bits = encryption?.bits;
  if (bits !== undefined && (bits & MAY_PRINT) === 0) throw new CleanCopyFailure('print-forbidden');
  signal.throwIfAborted();
  await drawMissingAppearances(source, options.font);
  const sourcePages = source.getPages();
  // before the annotations are drawn, so a run the page's own content leaves open cannot hide them
  const prints = printVisibility(source);
  if (source.catalog.has(PDFName.of('OCProperties'))) bakeOptionalContent(source, prints);
  for (const page of sourcePages) drawPrintableAnnotations(page, prints);
  signal.throwIfAborted();

  const copy = await PDFDocument.create({ updateMetadata: false });
  // one copier, so an object several pages share is copied once
  const copier = PDFObjectCopier.for(source.context, copy.context);
  const copiedPages = sourcePages.map((page) => {
    const stripped = page.node.clone();
    for (const key of stripped.keys()) if (!PAGE_KEYS.has(key.decodeText())) stripped.delete(key);
    const leaf = copier.copy(stripped) as PDFPageLeaf;
    return PDFPage.of(leaf, copy.context.register(leaf), copy);
  });
  for (const page of copiedPages) scrub(copy.context, page.node.Resources() ?? PDFNull);

  const drawable = copiedPages.filter((page) => page.node.Contents() !== undefined);
  const embedded = new Map((await copy.embedPages(drawable)).map((page, index) => [drawable[index]!, page] as const));
  for (const [index, page] of copiedPages.entries()) {
    signal.throwIfAborted();
    const [x0, y0, x1, y1] = normalized(numbers(copy.context, page.node.MediaBox(), 4) ?? [0, 0, 612, 792]);
    const target = copy.addPage([x1 - x0, y1 - y0]);
    target.setMediaBox(x0, y0, x1 - x0, y1 - y0);
    const crop = numbers(copy.context, page.node.get(PDFName.of('CropBox')), 4);
    if (crop !== undefined) {
      const [cx0, cy0, cx1, cy1] = normalized(crop);
      target.setCropBox(cx0, cy0, cx1 - cx0, cy1 - cy0);
    }
    // a /Rotate that is no multiple of 90 is ignored, as pdf.js ignores it
    const turn = ((page.getRotation().angle % 360) + 360) % 360;
    if (turn % 90 === 0) target.setRotation(degrees(turn));
    const content = embedded.get(page);
    if (content !== undefined) {
      await content.embed();
      target.drawPage(content, { x: x0, y: y0 });
    }
    // pdf-lib gives every page it lays out an empty /Annots
    target.node.delete(PDFName.of('Annots'));
    options.onPage(index + 1, copiedPages.length);
    await nextTask();
  }
  signal.throwIfAborted();
  dropUnreachable(copy.context);

  // A source that allows only low-quality printing passes its permissions on, so the print engine degrades it as Chrome does.
  // Bit 12 means something from revision 3 only; the view, which reads pdf.js's flags, calls an older one low-quality too.
  if (encryption !== undefined && bits !== undefined && encryption.revision >= 3 && (bits & MAY_PRINT_HIGH) === 0) {
    copy.encrypt({
      algorithm: 'AES-256',
      userPassword: '',
      ownerPassword: randomPassword(),
      permissions: {
        printing: 'lowResolution',
        modifying: (bits & MAY_MODIFY) !== 0,
        copying: (bits & MAY_COPY) !== 0,
        annotating: (bits & MAY_ANNOTATE) !== 0,
        fillingForms: (bits & MAY_FILL) !== 0,
        contentAccessibility: (bits & MAY_EXTRACT) !== 0,
        documentAssembly: (bits & MAY_ASSEMBLE) !== 0,
      },
    });
  }
  return copy.save({ updateFieldAppearances: false });
}
