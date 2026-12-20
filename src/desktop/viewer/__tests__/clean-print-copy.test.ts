import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream, PDFString, StandardFonts, type EncryptionAlgorithm, type PDFPage } from '@cantoo/pdf-lib';
import { extractText, getDocumentProxy } from 'unpdf';
import { describe, expect, it } from 'vitest';
import { buildCleanPrintCopy, CleanCopyFailure } from '../clean-print-copy';
import {
  LOCKED_TEXT,
  LOCKED_USER_PASSWORD,
  NEED_APPEARANCES_TYPED,
  NEED_APPEARANCES_TYPED_FIELD,
  NEED_APPEARANCES_TYPED_SIZE,
  NEED_APPEARANCES_VALUE,
  PRINT_BODY,
  PRINT_CITY_FIELD,
  PRINT_DROPPED,
  PRINT_GREEK_VALUE,
  PRINT_KEPT,
  PRINT_LATIN_VALUE,
  PRINT_LAYERS,
  PRINT_AFTER_HIDDEN,
  MASK_HIDDEN_RUN,
  MASK_HIDDEN_GROUP,
  GLYPH_HIDDEN_RUN,
  inkIn,
  layerBox,
  masksAndGlyphsPdf,
  PRINT_PAGE_GEOMETRY,
  PRINT_TENANT_FIELD,
  decodedContent,
  forbiddenIn,
  liberationSans,
  lockedPdf,
  needAppearancesPdf,
  printPdf,
  streamContents,
} from './print-fixtures';

// pdf.js is unpdf's build of pdfjs-dist 6.5.438, the version the view bundles, so the copy is built from what the view's
// saveDocument() really writes.

/** pdf.js's saveDocument() of `bytes` after typing `values` into the fields they name. */
async function savedByPdfjs(bytes: Uint8Array, values: Readonly<Record<string, string>>, password?: string): Promise<Uint8Array> {
  const pdf = await getDocumentProxy(bytes.slice(), password === undefined ? {} : { password });
  for (let number = 1; number <= pdf.numPages; number += 1) {
    for (const annotation of await (await pdf.getPage(number)).getAnnotations() as Array<{ id: string; fieldName?: string }>) {
      const value = annotation.fieldName === undefined ? undefined : values[annotation.fieldName];
      if (value !== undefined) pdf.annotationStorage.setValue(annotation.id, { value });
    }
  }
  return pdf.saveDocument();
}

interface Built {
  readonly copy: Uint8Array;
  readonly pages: Array<readonly [number, number]>;
}

async function cleanCopy(saved: Uint8Array, password?: string): Promise<Built> {
  const pages: Array<readonly [number, number]> = [];
  const copy = await buildCleanPrintCopy(saved.slice(), {
    password,
    font: () => Promise.resolve(liberationSans()),
    onPage: (done, total) => pages.push([done, total]),
    signal: new AbortController().signal,
  });
  return { copy, pages };
}

const textOf = async (bytes: Uint8Array, password?: string): Promise<string> => (await extractText(await getDocumentProxy(bytes.slice(), password === undefined ? {} : { password }), { mergePages: true })).text;

/** The decoded /AP /N content pdf.js wrote for the field `name`'s widget in `saved`, or undefined when it wrote none. */
async function appearanceOf(saved: Uint8Array, name: string): Promise<string | undefined> {
  const doc = await PDFDocument.load(saved, { updateMetadata: false });
  const widget = doc.getForm().getField(name).acroField.getWidgets()[0]!;
  const normal = widget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.lookupMaybe(PDFName.of('N'), PDFStream);
  return normal === undefined ? undefined : decodedContent(normal);
}

const boxOf = (page: PDFPage, key: 'MediaBox' | 'CropBox'): number[] | undefined => {
  const box = page.node.lookupMaybe(PDFName.of(key), PDFArray);
  return box?.asArray().map((value) => (value as PDFNumber).asNumber());
};

describe('the clean print copy', () => {
  it('holds no action, script, form, XFA, name tree, attached file, link or annotation, from a PDF that has all of them', async () => {
    const saved = await savedByPdfjs(await printPdf(), { [PRINT_TENANT_FIELD]: PRINT_GREEK_VALUE, [PRINT_CITY_FIELD]: PRINT_LATIN_VALUE });
    expect((await forbiddenIn(saved)).length).toBeGreaterThan(20);
    const { copy } = await cleanCopy(saved);
    expect(await forbiddenIn(copy)).toEqual([]);
    const doc = await PDFDocument.load(copy);
    expect(doc.catalog.has(PDFName.of('AcroForm'))).toBe(false);
    expect(doc.getPages().every((page) => page.node.Annots() === undefined)).toBe(true);
  });

  it('keeps each page\'s count, MediaBox, CropBox and rotation, and reports each page as it embeds it', async () => {
    const { copy, pages } = await cleanCopy(await savedByPdfjs(await printPdf(), {}));
    const doc = await PDFDocument.load(copy);
    expect(doc.getPageCount()).toBe(PRINT_PAGE_GEOMETRY.length);
    expect(doc.getPages().map((page) => ({ mediaBox: boxOf(page, 'MediaBox'), cropBox: page.node.has(PDFName.of('CropBox')) ? boxOf(page, 'CropBox') : boxOf(page, 'MediaBox'), rotate: page.getRotation().angle }))).toEqual(PRINT_PAGE_GEOMETRY.map((page) => ({ ...page, mediaBox: [...page.mediaBox], cropBox: [...page.cropBox] })));
    expect(pages).toEqual([[1, 2], [2, 2]]);
  });

  it('draws the page content, the filled fields and the printable annotations, and nothing hidden or for the screen only', async () => {
    const { copy } = await cleanCopy(await savedByPdfjs(await printPdf(), { [PRINT_TENANT_FIELD]: PRINT_GREEK_VALUE, [PRINT_CITY_FIELD]: PRINT_LATIN_VALUE }));
    const text = await textOf(copy);
    for (const kept of [...PRINT_BODY, PRINT_GREEK_VALUE, PRINT_LATIN_VALUE, ...PRINT_KEPT]) expect(text, kept).toContain(kept);
    for (const dropped of PRINT_DROPPED) expect(text, dropped).not.toContain(dropped);
  });

  it('draws pdf.js\'s own appearance of a field it drew, byte for byte, and generates one only where pdf.js wrote none', async () => {
    const saved = await savedByPdfjs(await printPdf(), { [PRINT_TENANT_FIELD]: PRINT_GREEK_VALUE, [PRINT_CITY_FIELD]: PRINT_LATIN_VALUE });
    const city = await appearanceOf(saved, PRINT_CITY_FIELD);
    expect(city).toContain('Tf');
    // pdf.js writes no appearance for a value its field's font cannot encode
    expect(await appearanceOf(saved, PRINT_TENANT_FIELD)).toBeUndefined();
    const { copy } = await cleanCopy(saved);
    expect(streamContents(await PDFDocument.load(copy))).toContain(city);
  });

  it('prints a value held with no appearance under /NeedAppearances and one typed there, in the field\'s /DA size', async () => {
    const saved = await savedByPdfjs(await needAppearancesPdf(), { [NEED_APPEARANCES_TYPED_FIELD]: NEED_APPEARANCES_TYPED });
    const { copy } = await cleanCopy(saved);
    const text = await textOf(copy);
    expect(text).toContain(NEED_APPEARANCES_VALUE);
    expect(text).toContain(NEED_APPEARANCES_TYPED);
    expect(streamContents(await PDFDocument.load(copy)).some((content) => content.includes(`${NEED_APPEARANCES_TYPED_SIZE} Tf`))).toBe(true);
    expect(await forbiddenIn(copy)).toEqual([]);
  });

  it('fails with missing-glyph, never printing a blank field, when a value has a character the print font cannot draw', async () => {
    const saved = await savedByPdfjs(await printPdf(), { [PRINT_TENANT_FIELD]: '漢字' });
    await expect(cleanCopy(saved)).rejects.toEqual(new CleanCopyFailure('missing-glyph'));
  });

  it('prints each optional content group as ISO 32000-1 8.11.4.4 does: /D, the Print event\'s /AS, memberships, /VE, a form and an annotation', async () => {
    const saved = await savedByPdfjs(await printPdf(), {});
    const sourceText = await textOf(saved);
    for (const layer of PRINT_LAYERS.filter((each) => each.text !== 'DRAFT-NOTE')) expect(sourceText, layer.text).toContain(layer.text);
    const { copy } = await cleanCopy(saved);
    const inked = await Promise.all(PRINT_LAYERS.map(async (layer) => [layer.text, (await inkIn(copy, 2, layerBox(layer))) > 0] as const));
    expect(Object.fromEntries(inked)).toEqual(Object.fromEntries(PRINT_LAYERS.map((layer) => [layer.text, layer.prints])));
    const doc = await PDFDocument.load(copy);
    expect(doc.catalog.has(PDFName.of('OCProperties'))).toBe(false);
    expect(streamContents(doc).filter((content) => /\/OC\s*\/[^\s/]+\s*BDC/.test(content))).toEqual([]);
  });

  it('keeps visible text after hidden text in one text object exactly where it was, the hidden text shown invisibly', async () => {
    const saved = await savedByPdfjs(await printPdf(), {});
    const where = async (bytes: Uint8Array): Promise<number[] | undefined> => {
      const page = await (await getDocumentProxy(bytes.slice())).getPage(2);
      const item = (await page.getTextContent()).items.find((each) => 'str' in each && each.str.includes(PRINT_AFTER_HIDDEN));
      return item !== undefined && 'transform' in item ? item.transform as number[] : undefined;
    };
    const { copy } = await cleanCopy(saved);
    const [before, after] = [await where(saved), await where(copy)];
    expect(before).toBeDefined();
    expect(after).toEqual(before);
    const prefix = PRINT_LAYERS.find((layer) => layer.text === 'HIDDEN-PREFIX')!;
    expect(await inkIn(saved, 2, layerBox(prefix))).toBeGreaterThan(0);
    expect(await inkIn(copy, 2, layerBox(prefix))).toBe(0);
    expect(streamContents(await PDFDocument.load(copy)).some((content) => content.includes(`3 Tr (${prefix.text}) Tj 0 Tr`))).toBe(true);
  });

  it('bakes soft mask groups and Type 3 glyphs: a hidden run paints nothing, and a mask group hidden by its /OC holds nothing', async () => {
    const saved = await savedByPdfjs(await masksAndGlyphsPdf(), {});
    const before = streamContents(await PDFDocument.load(saved));
    for (const marked of [MASK_HIDDEN_RUN, MASK_HIDDEN_GROUP, GLYPH_HIDDEN_RUN]) expect(before.some((content) => content.includes(`${marked} f`)), marked).toBe(true);
    const streams = streamContents(await PDFDocument.load((await cleanCopy(saved)).copy));
    expect(streams.some((content) => content.includes(`${MASK_HIDDEN_RUN} n`))).toBe(true);
    expect(streams.some((content) => content.includes(`${GLYPH_HIDDEN_RUN} n`))).toBe(true);
    expect(streams.filter((content) => content.includes(`${MASK_HIDDEN_RUN} f`) || content.includes(`${GLYPH_HIDDEN_RUN} f`) || content.includes(MASK_HIDDEN_GROUP))).toEqual([]);
    expect(streams.filter((content) => /\/OC\s*\/[^\s/]+\s*BDC/.test(content))).toEqual([]);
  });

  it('draws a form once per text rendering mode where its baked content depends on it', async () => {
    const source = await PDFDocument.create();
    const context = source.context;
    const page = source.addPage([400, 300]);
    const draft = context.register(context.obj({ Type: 'OCG', Name: PDFString.of('Draft'), Usage: { Print: { PrintState: 'OFF' } } }));
    source.catalog.set(PDFName.of('OCProperties'), context.obj({ OCGs: [draft], D: { AS: [{ Event: 'Print', Category: ['Print'], OCGs: [draft] }] } }));
    const font = context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });
    // the form's text inherits the rendering mode of where it is drawn: fill (0), then stroke (1)
    const form = context.register(context.stream('BT /F1 10 Tf 40 100 Td /OC /Draft BDC (INHERITS) Tj EMC (SHOWN) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 300], Resources: { Font: { F1: font }, Properties: { Draft: draft } } }));
    page.node.setXObject(PDFName.of('Fm0'), form);
    page.node.addContentStream(context.register(context.stream('q /Fm0 Do Q q 1 Tr /Fm0 Do Q')));
    const saved = await savedByPdfjs(await source.save(), {});
    const streams = streamContents(await PDFDocument.load((await cleanCopy(saved)).copy));
    expect(streams.filter((content) => content.includes('(INHERITS) Tj')).sort()).toEqual([
      'BT /F1 10 Tf 40 100 Td /OC BMC 3 Tr (INHERITS) Tj 0 Tr EMC (SHOWN) Tj ET',
      'BT /F1 10 Tf 40 100 Td /OC BMC 3 Tr (INHERITS) Tj 1 Tr EMC (SHOWN) Tj ET',
    ]);
  });

  it('draws the filled fields and annotations even when the page\'s own content leaves a hidden run open', async () => {
    const source = await PDFDocument.create();
    const context = source.context;
    const page = source.addPage([612, 792]);
    const draft = context.register(context.obj({ Type: 'OCG', Name: PDFString.of('Draft'), Usage: { Print: { PrintState: 'OFF' } } }));
    source.catalog.set(PDFName.of('OCProperties'), context.obj({ OCGs: [draft], D: { BaseState: 'ON', AS: [{ Event: 'Print', Category: ['Print'], OCGs: [draft] }] } }));
    const resources = page.node.normalizedEntries().Resources;
    resources.set(PDFName.of('Properties'), context.obj({ Draft: draft }));
    resources.lookup(PDFName.of('Font'), PDFDict).set(PDFName.of('F1'), context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
    page.node.addContentStream(context.register(context.stream('/OC /Draft BDC BT /F1 10 Tf 72 700 Td (OPEN-DRAFT) Tj ET')));
    const field = source.getForm().createTextField('Kept');
    field.addToPage(page, { x: 72, y: 600, width: 260, height: 24, font: await source.embedFont(StandardFonts.Helvetica) });
    const saved = await savedByPdfjs(await source.save({ updateFieldAppearances: false }), { Kept: PRINT_LATIN_VALUE });
    const { copy } = await cleanCopy(saved);
    // the field (72, 600)-(332, 624) shows its value; the open run's text at (72, 700) paints nothing
    expect(await textOf(copy)).toContain(PRINT_LATIN_VALUE);
    expect(await inkIn(copy, 1, [72, 600, 332, 624])).toBeGreaterThan(0);
    expect(await inkIn(saved, 1, [72, 698, 140, 707])).toBeGreaterThan(0);
    expect(await inkIn(copy, 1, [72, 698, 140, 707])).toBe(0);
  });

  it('draws a filled field in its /Rect when the page\'s own content ends with a top-level cm and a clip', async () => {
    const source = await PDFDocument.create();
    const page = source.addPage([612, 792]);
    const font = await source.embedFont(StandardFonts.Helvetica);
    page.drawText('BODY', { x: 72, y: 700, size: 14, font });
    // Skia's and Chrome's flip, left in force with a clip, as their PDFs end their page content
    page.node.addContentStream(source.context.register(source.context.stream('1 0 0 -1 0 792 cm 0 0 612 400 re W n')));
    source.getForm().createTextField('Kept').addToPage(page, { x: 72, y: 600, width: 260, height: 24, font });
    const saved = await savedByPdfjs(await source.save({ updateFieldAppearances: false }), { Kept: PRINT_LATIN_VALUE });
    const { copy } = await cleanCopy(saved);
    expect(await inkIn(copy, 1, [72, 600, 332, 624])).toBeGreaterThan(0);
    // where the flip and its clip would put the field
    expect(await inkIn(copy, 1, [72, 168, 332, 192])).toBe(0);
  });

  it('keeps pdf.js\'s appearance of a widget it drew when another widget of the same field gets a generated one', async () => {
    const source = await PDFDocument.create();
    const page = source.addPage([612, 792]);
    const field = source.getForm().createTextField('Two places');
    field.setText('Shown twice');
    const font = await source.embedFont(StandardFonts.Helvetica);
    field.addToPage(page, { x: 72, y: 600, width: 260, height: 24, font });
    field.addToPage(page, { x: 72, y: 500, width: 260, height: 24, font });
    const [drawn, bare] = field.acroField.getWidgets();
    bare!.dict.delete(PDFName.of('AP'));
    field.acroField.dict.set(PDFName.of('V'), PDFString.of('Shown twice'));
    const saved = await savedByPdfjs(await source.save({ updateFieldAppearances: false }), {});
    const kept = decodedContent((await PDFDocument.load(saved)).context.lookup(drawn!.dict.lookup(PDFName.of('AP'), PDFDict).get(PDFName.of('N'))) as PDFStream);
    const { copy } = await cleanCopy(saved);
    const streams = streamContents(await PDFDocument.load(copy));
    expect(streams).toContain(kept);
    expect(streams.filter((content) => content.includes('Tj')).length).toBeGreaterThanOrEqual(2);
  });

  it('stops between pages once cancelled', async () => {
    const controller = new AbortController();
    const pages: number[] = [];
    const saved = await savedByPdfjs(await printPdf(), {});
    const building = buildCleanPrintCopy(saved, {
      font: () => Promise.resolve(liberationSans()),
      onPage: (done) => {
        pages.push(done);
        controller.abort();
      },
      signal: controller.signal,
    });
    await expect(building).rejects.toMatchObject({ name: 'AbortError' });
    expect(pages).toEqual([1]);
  });

  it.each<EncryptionAlgorithm>(['RC4-40', 'RC4-128', 'AES-128', 'AES-256'])('prints a %s PDF opened with its user password, filled, as a copy with no encryption', async (algorithm) => {
    const saved = await savedByPdfjs(await lockedPdf(algorithm), { [PRINT_TENANT_FIELD]: PRINT_GREEK_VALUE }, LOCKED_USER_PASSWORD);
    const { copy } = await cleanCopy(saved, LOCKED_USER_PASSWORD);
    const doc = await PDFDocument.load(copy);
    expect(doc.isEncrypted).toBe(false);
    const text = await textOf(copy);
    expect(text).toContain(LOCKED_TEXT);
    expect(text).toContain(PRINT_GREEK_VALUE);
    expect(await forbiddenIn(copy)).toEqual([]);
  });

  it('refuses a locked PDF without its password', async () => {
    const saved = await savedByPdfjs(await lockedPdf('AES-256'), {}, LOCKED_USER_PASSWORD);
    await expect(cleanCopy(saved)).rejects.toThrow();
  });

  it('keeps a low-quality-only print permission: the copy opens with no password and holds the source\'s permission bits under a random owner password', async () => {
    const source = await lockedPdf('AES-256', { userPassword: '', printing: 'lowResolution' });
    const permissions = (bytes: Uint8Array): Promise<{ p: number; o: string; cipher: [number, number] }> => PDFDocument.load(bytes, { ignoreEncryption: true }).then((doc) => {
      const encrypt = doc.context.lookup(doc.context.trailerInfo.Encrypt, PDFDict);
      const number = (key: string): number => encrypt.lookup(PDFName.of(key), PDFNumber).asNumber();
      return { p: number('P'), o: encrypt.get(PDFName.of('O'))!.toString(), cipher: [number('V'), number('R')] };
    });
    const saved = await savedByPdfjs(source, {});
    const [first, second] = [await cleanCopy(saved), await cleanCopy(saved)];
    const [sourceBits, firstBits, secondBits] = [await permissions(source), await permissions(first.copy), await permissions(second.copy)];
    // print (bit 3) on, high-quality print (bit 12) off
    expect([firstBits.p & 4, firstBits.p & 2048]).toEqual([4, 0]);
    expect(firstBits.p).toBe(sourceBits.p);
    // AES-256: V 5, R 6
    expect(firstBits.cipher).toEqual([5, 6]);
    expect(firstBits.o).not.toBe(secondBits.o);
    expect(await textOf(first.copy, '')).toContain(LOCKED_TEXT);
    expect(await forbiddenIn(first.copy, '')).toEqual([]);
  });

  it('refuses a PDF whose permissions forbid printing', async () => {
    const saved = await savedByPdfjs(await lockedPdf('AES-256', { userPassword: '', printing: false }), {});
    await expect(cleanCopy(saved)).rejects.toEqual(new CleanCopyFailure('print-forbidden'));
  });
});
