import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PDFDocument, PDFName, PDFNumber, PDFString, StandardFonts, type PDFDict, type PDFFont, type PDFPage, type PDFRef, type PDFTextField } from '@cantoo/pdf-lib';
import { REPO_ROOT } from './hermetic';

// The PDF viewer specs' files: generated here with pdf-lib, except the committed encrypted one (fixtures/pdf/README.md).

export const PDF_FIXTURES = path.join(REPO_ROOT, 'e2e', 'desktop', 'fixtures', 'pdf');
export const protectedPdf = (): Buffer => fs.readFileSync(path.join(PDF_FIXTURES, 'protected.pdf'));
export const PROTECTED_PASSWORD = 'Damocles-PW-Right-5c1e';
export const WRONG_PASSWORD = 'Damocles-PW-Wrong-9b7d';

export const LEASE_WEB_URL = 'https://example.com/lease/terms?ref=2026-12&section=4';
// attach and an unknown field, which main drops from the address it shows and opens
export const LEASE_MAIL_URL = 'mailto:lettings@example.com?attach=C%3A%5CUsers%5Csecret.txt&x-unknown=1';
export const LEASE_MAIL_SHOWN = 'mailto:lettings@example.com';
export const LEASE_PAGES = 120;
// the page of the lease's links and its "Tenant name" field
export const LINKS_PAGE = 4;
export const TENANT_FIELD = 'Tenant name';
// "deposit" by page, 17 in all; from page 4 the first match is 3 of 17.
export const FIND_PHRASE = 'deposit';
export const DEPOSITS: Readonly<Record<number, number>> = { 2: 2, 4: 2, 5: 1, 7: 1, 9: 1, 12: 2, 18: 1, 31: 1, 44: 1, 45: 1, 60: 1, 88: 1, 101: 1, 117: 1 };

export const LINKS_WEB_URL = 'https://example.com/terms?from=links';
// the longest address main shows whole
export const LONG_URL = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`;
export const CONTROL_URL = 'https://example.com/control';
export const SCRIPT_SENTINEL = 'SCRIPT-RAN-7f3a';
// Every way a PDF script would show itself: a page move, the field, a browser, an alert, the console.
const SCRIPT = `this.pageNum = 2; this.getField("Tenant name").value = "${SCRIPT_SENTINEL}"; app.launchURL("https://openaction.invalid/${SCRIPT_SENTINEL}", true); app.alert("${SCRIPT_SENTINEL}"); console.println("${SCRIPT_SENTINEL}");`;

const LETTER: [number, number] = [612, 792];
const SENTENCES = [
  'The Landlord lets and the Tenant takes the Premises for the Term on the terms of this Agreement.',
  'Rent is payable monthly in advance on the first day of each month by bank transfer.',
  'The Tenant keeps the Premises clean and in good repair, fair wear and tear excepted.',
  'Either party may end this Agreement by giving two months notice in writing.',
  'Utilities, including electricity, water and internet, are paid by the Tenant.',
];

type Rect = readonly [number, number, number, number];

const save = async (doc: PDFDocument): Promise<Buffer> => Buffer.from(await doc.save());

function lines(page: PDFPage, font: PDFFont, texts: readonly string[], top = 700): void {
  texts.forEach((text, index) => page.drawText(text, { x: 72, y: top - index * 22, size: 11, font }));
}

/**
 * Link annotations and named form fields on `doc`'s pages. A named one sits in a tagged structure tree whose /Alt pdf.js gives
 * its <a> or <input> as aria-label (pdf.js names no input from a field's /TU), which is how the specs find it by role and name.
 */
function linker(doc: PDFDocument): {
  link(page: PDFPage, rect: Rect, action: PDFDict, name?: string): PDFRef;
  textField(page: PDFPage, font: PDFFont, name: string, rect: Rect, value?: string): PDFTextField;
  finish(): void;
} {
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  const documentRef = ctx.nextRef();
  const elements: PDFRef[] = [];
  const tag = (page: PDFPage, annotation: PDFRef, role: string, name: string): void => {
    elements.push(ctx.register(ctx.obj({ Type: 'StructElem', S: role, P: documentRef, Alt: PDFString.of(name), K: [ctx.obj({ Type: 'OBJR', Obj: annotation, Pg: page.ref })] })));
  };
  return {
    link(page, rect, action, name) {
      const structParent = name === undefined ? {} : { StructParent: elements.length };
      const annotation = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [...rect], Border: [0, 0, 0], A: action, ...structParent }));
      page.node.addAnnot(annotation);
      if (name !== undefined) tag(page, annotation, 'Link', name);
      return annotation;
    },
    textField(page, font, name, [x, y, right, top], value) {
      const field = doc.getForm().createTextField(name);
      if (value !== undefined) field.setText(value);
      field.addToPage(page, { x, y, width: right - x, height: top - y, font });
      for (const widget of field.acroField.getWidgets()) {
        widget.dict.set(PDFName.of('StructParent'), PDFNumber.of(elements.length));
        tag(page, ctx.getObjectRef(widget.dict)!, 'Form', name);
      }
      return field;
    },
    finish() {
      ctx.assign(documentRef, ctx.obj({ Type: 'StructElem', S: 'Document', P: rootRef, K: elements }));
      ctx.assign(rootRef, ctx.obj({ Type: 'StructTreeRoot', K: documentRef, ParentTree: ctx.obj({ Nums: elements.flatMap((element, index) => [PDFNumber.of(index), element]) }), ParentTreeNextKey: elements.length }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
      doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }));
    },
  };
}

const uri = (doc: PDFDocument, url: string): PDFDict => doc.context.obj({ S: 'URI', URI: PDFString.of(url) });
const javaScript = (doc: PDFDocument): PDFDict => doc.context.obj({ S: 'JavaScript', JS: PDFString.of(SCRIPT) });

/**
 * lease-agreement.pdf: 120 pages, "deposit" 17 times, and on page 4 a web link, a mail link and an empty "Tenant name" field,
 * named as the design names them.
 */
export async function leaseAgreement(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const links = linker(doc);
  for (let n = 1; n <= LEASE_PAGES; n += 1) {
    const page = doc.addPage(LETTER);
    const deposits = Array.from({ length: DEPOSITS[n] ?? 0 }, (_, index) => `Clause ${index + 1}: the ${FIND_PHRASE} is held in a separate client account.`);
    lines(page, font, [`Residential Lease Agreement, page ${n} of ${LEASE_PAGES}`, SENTENCES[n % SENTENCES.length] ?? '', ...deposits]);
    if (n !== LINKS_PAGE) continue;
    page.drawText('The full terms are at example.com/lease/terms.', { x: 72, y: 500, size: 12, font });
    page.drawText('Questions go to lettings@example.com.', { x: 72, y: 470, size: 12, font });
    links.link(page, [72, 495, 330, 515], uri(doc, LEASE_WEB_URL), 'example.com/lease/terms');
    links.link(page, [72, 465, 300, 485], uri(doc, LEASE_MAIL_URL), 'lettings@example.com');
    page.drawText('Tenant name', { x: 72, y: 430, size: 11, font });
    links.textField(page, font, TENANT_FIELD, [72, 396, 332, 420]);
  }
  links.finish();
  return save(doc);
}

/** links.pdf, page 1: a web link "Terms", the lease's mail link "Email", a file: and a javascript: URI, "Go to page 3" and a 2,048-character "Long address". */
export async function linksPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const links = linker(doc);
  const pages = [1, 2, 3].map((n) => {
    const page = doc.addPage(LETTER);
    lines(page, font, [`Links, page ${n}`]);
    return page;
  });
  const first = pages[0]!;
  lines(first, font, ['Terms', 'Email', 'A file on this computer', 'A script address', 'Go to page 3', 'Long address'], 600);
  links.link(first, [72, 595, 300, 613], uri(doc, LINKS_WEB_URL), 'Terms');
  links.link(first, [72, 573, 300, 591], uri(doc, LEASE_MAIL_URL), 'Email');
  links.link(first, [72, 551, 300, 569], uri(doc, 'file:///C:/Windows/win.ini'));
  links.link(first, [72, 529, 300, 547], uri(doc, 'javascript:alert(1)'));
  links.link(first, [72, 507, 300, 525], doc.context.obj({ S: 'GoTo', D: [pages[2]!.ref, PDFName.of('Fit')] }), 'Go to page 3');
  links.link(first, [72, 485, 300, 503], uri(doc, LONG_URL), 'Long address');
  links.finish();
  return save(doc);
}

/**
 * scripted.pdf: JavaScript in the /OpenAction, a /Names /JavaScript entry, page 1's /AA /O, a link's /A, and the "Tenant name"
 * field's /AA /F and /K, each doing everything SCRIPT does; and a plain web link, "Control link", to show a click would be seen.
 */
export async function scriptedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const links = linker(doc);
  const pages = [1, 2, 3].map((n) => {
    const page = doc.addPage(LETTER);
    lines(page, font, [`Scripted, page ${n}`]);
    return page;
  });
  const first = pages[0]!;
  lines(first, font, ['Run the script', 'Control link'], 600);
  links.link(first, [72, 595, 300, 613], javaScript(doc));
  links.link(first, [72, 573, 300, 591], uri(doc, CONTROL_URL), 'Control link');
  const field = doc.getForm().createTextField('Tenant name');
  field.setText('original');
  field.addToPage(first, { x: 72, y: 480, width: 220, height: 24, font });
  field.acroField.dict.set(PDFName.of('AA'), ctx.obj({ F: javaScript(doc), K: javaScript(doc) }));
  first.node.set(PDFName.of('AA'), ctx.obj({ O: javaScript(doc) }));
  doc.catalog.set(PDFName.of('OpenAction'), javaScript(doc));
  doc.catalog.set(PDFName.of('Names'), ctx.obj({ JavaScript: ctx.obj({ Names: [PDFString.of('init'), javaScript(doc)] }) }));
  links.finish();
  return save(doc);
}

export const FORM_VALUE = 'Maria Papadopoulou';

/** form.pdf: one text field, "Tenant name", holding FORM_VALUE. */
export async function formPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const links = linker(doc);
  const page = doc.addPage(LETTER);
  lines(page, font, ['Tenancy form']);
  links.textField(page, font, TENANT_FIELD, [72, 600, 332, 624], FORM_VALUE);
  links.finish();
  return save(doc);
}

const PADDING_BLOCK_BYTES = 8 * 1024 * 1024;

/**
 * Writes a one-page PDF of exactly `bytes` bytes to `file`, streamed, so the specs never hold it: the page comes first and an
 * object nothing references pads the rest, so a view reads only the start and the end of it.
 */
export async function writePaddedPdf(file: string, bytes: number): Promise<void> {
  const content = 'BT /F1 24 Tf 72 700 Td (A large copy) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let head = '%PDF-1.7\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(head.length);
    head += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  offsets.push(head.length);
  const xref = (paddingBytes: number): string => {
    const start = head.length + `6 0 obj\n<< /Length ${paddingBytes} >>\nstream\n`.length + paddingBytes + '\nendstream\nendobj\n'.length;
    const rows = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    return `xref\n0 7\n0000000000 65535 f \n${rows}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  };
  // The padding's length is written in its own header and in startxref, so the total is found by a few corrections.
  const totalWith = (paddingBytes: number): number => head.length + `6 0 obj\n<< /Length ${paddingBytes} >>\nstream\n`.length + paddingBytes + '\nendstream\nendobj\n'.length + xref(paddingBytes).length;
  let padding = bytes - head.length;
  for (let step = 0; step < 4 && totalWith(padding) !== bytes; step += 1) padding -= totalWith(padding) - bytes;
  if (totalWith(padding) !== bytes) throw new Error(`no padded PDF is exactly ${bytes} bytes`);
  const block = randomBytes(PADDING_BLOCK_BYTES);
  const out = await fs.promises.open(file, 'w');
  try {
    await out.write(`${head}6 0 obj\n<< /Length ${padding} >>\nstream\n`);
    for (let left = padding; left > 0; left -= PADDING_BLOCK_BYTES) await out.write(block, 0, Math.min(left, PADDING_BLOCK_BYTES));
    await out.write(`\nendstream\nendobj\n${xref(padding)}`);
  } finally {
    await out.close();
  }
}

/**
 * decoders.pdf: what pdf.js's worker fetches from the view's origin: a CCITT G4 image (jbig2.wasm), an ICCBased CMYK fill
 * (qcms_bg.wasm), a DeviceCMYK fill (the CMYK profile) and text in a CID font with a predefined CMap (cmaps/90ms-RKSJ-H.bcmap).
 */
export async function decodersPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage(LETTER);
  // eight all-white G4 rows are one V0 bit each; Decode [1 0] paints them black
  const g4 = ctx.register(ctx.stream(new Uint8Array([0xff]), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Decode: [1, 0], Filter: 'CCITTFaxDecode', DecodeParms: { K: -1, Columns: 8, Rows: 8 } }));
  page.node.setXObject(PDFName.of('G4'), g4);
  const profile = ctx.register(ctx.stream(fs.readFileSync(path.join(REPO_ROOT, 'node_modules', 'pdfjs-dist', 'iccs', 'CGATS001Compat-v2-micro.icc')), { N: 4 }));
  page.node.normalizedEntries().Resources.set(PDFName.of('ColorSpace'), ctx.obj({ CS0: [PDFName.of('ICCBased'), profile] }));
  const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'MS-Mincho', Flags: 4, FontBBox: [0, -200, 1000, 900], ItalicAngle: 0, Ascent: 880, Descent: -120, CapHeight: 700, StemV: 80 }));
  const cid = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'CIDFontType0', BaseFont: 'MS-Mincho', CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Japan1'), Supplement: 2 }, FontDescriptor: descriptor }));
  page.node.setFontDictionary(PDFName.of('F1'), ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'MS-Mincho', Encoding: '90ms-RKSJ-H', DescendantFonts: [cid] })));
  page.node.addContentStream(ctx.register(ctx.stream('q 200 0 0 200 72 500 cm /G4 Do Q /CS0 cs 0 1 1 0 sc 320 500 200 200 re f 0 1 1 0 k 72 250 100 100 re f BT /F1 36 Tf 72 400 Td <93fa967b> Tj ET')));
  return save(doc);
}

/** A file named .pdf that pdf.js finds no PDF structure in. */
export const damagedPdf = (): Buffer => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(4096, 'not a PDF object\n')]);

/**
 * A large PDF: `pages` pages each with an incompressible image of `imageBytes`. Every page object comes first, as linearized
 * files and most producers write them: pdf.js reads every page object of a flat page tree on open, so page objects spread
 * through the file would be fetched whole. With form, page 1 holds an empty "Tenant name" field.
 */
export async function largePdf(pages: number, imageBytes: number, { form = false }: { readonly form?: boolean } = {}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const all = Array.from({ length: pages }, () => doc.addPage(LETTER));
  if (form) {
    const links = linker(doc);
    links.textField(all[0]!, font, TENANT_FIELD, [72, 640, 332, 664]);
    links.finish();
  }
  const side = Math.floor(Math.sqrt(imageBytes / 3));
  all.forEach((page, index) => {
    page.drawText(`Large document, page ${index + 1}`, { x: 72, y: 700, size: 24, font });
    const image = ctx.register(ctx.stream(randomBytes(side * side * 3), { Type: 'XObject', Subtype: 'Image', Width: side, Height: side, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
    page.node.setXObject(PDFName.of('Im0'), image);
    page.node.addContentStream(ctx.register(ctx.stream('q 300 0 0 300 72 300 cm /Im0 Do Q')));
  });
  return save(doc);
}
