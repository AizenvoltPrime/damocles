// One PDF export's merge: each printed page copied into one document with an outline entry, then saved with the document's
// metadata. pdf-lib parses and copies synchronously, so only the merge worker runs this.
import { PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFRef } from '@cantoo/pdf-lib';
import type { MergeMeta } from './protocol';

const PRODUCER = 'Damocles';
// PDF points per CSS px: 72 per inch over 96
const POINTS_PER_PX = 0.75;
// objects the save serializes between its yields to the worker's event loop
const OBJECTS_PER_TICK = 1000;

export class PdfMergeDocument {
  private readonly doc: PDFDocument;
  private readonly maxBytes: number;
  private readonly entries: { readonly page: PDFRef; readonly title: string }[] = [];
  private received = 0;

  private constructor(doc: PDFDocument, maxBytes: number) {
    this.doc = doc;
    this.maxBytes = maxBytes;
  }

  static async create(maxBytes: number): Promise<PdfMergeDocument> {
    return new PdfMergeDocument(await PDFDocument.create({ updateMetadata: false }), maxBytes);
  }

  /**
   * Copies the first page of `pdf` with `title` as its outline entry and its box `width` × `height` CSS px; 'refused' once the
   * pages passed the bound, before they are held: a copy keeps its page's content streams, fonts and images byte for byte, so the
   * merged PDF is about their sum.
   */
  async add(pdf: Uint8Array, title: string, width: number, height: number): Promise<'added' | 'refused'> {
    this.received += pdf.byteLength;
    if (this.received > this.maxBytes) return 'refused';
    const source = await PDFDocument.load(pdf, { updateMetadata: false });
    if (source.getPageCount() === 0) throw new Error('A printed page holds no page');
    const [page] = await this.doc.copyPages(source, [0]);
    // Chromium rounds a printed page to whole points, then to its 300 dpi device units (390 px prints 293.04 pt wide, not
    // 292.5), so the box goes back to the CSS size with its top left where Chromium drew from.
    const printed = page!.getMediaBox();
    const box = { width: width * POINTS_PER_PX, height: height * POINTS_PER_PX };
    page!.setMediaBox(printed.x, printed.y + printed.height - box.height, box.width, box.height);
    if (page!.node.CropBox()) page!.setCropBox(printed.x, printed.y + printed.height - box.height, box.width, box.height);
    this.doc.addPage(page!);
    this.entries.push({ page: page!.ref, title });
    return 'added';
  }

  /** The outline and metadata, then the saved PDF; 'refused' when it passed the bound. */
  async save(meta: MergeMeta): Promise<Uint8Array | 'refused'> {
    this.outline();
    const { doc } = this;
    doc.setTitle(meta.title, { showInWindowTitleBar: true });
    doc.setLanguage(meta.language);
    doc.setCreator(PRODUCER);
    doc.setProducer(PRODUCER);
    doc.setCreationDate(new Date(meta.date));
    doc.setModificationDate(new Date(meta.date));
    const bytes = await doc.save({ objectsPerTick: OBJECTS_PER_TICK, addDefaultPage: false, updateFieldAppearances: false });
    return bytes.byteLength > this.maxBytes ? 'refused' : bytes;
  }

  // pdf-lib has no outline API: one flat item a page, in page order, each fitting its page in the window (ISO 32000-1 12.3.3).
  private outline(): void {
    const { context, catalog } = this.doc;
    if (this.entries.length === 0) return;
    const root = context.nextRef();
    const items = this.entries.map(() => context.nextRef());
    this.entries.forEach((entry, index) => {
      const item = context.obj({ Title: PDFHexString.fromText(entry.title), Parent: root, Dest: [entry.page, 'Fit'] });
      if (index > 0) item.set(PDFName.of('Prev'), items[index - 1]!);
      if (index < items.length - 1) item.set(PDFName.of('Next'), items[index + 1]!);
      context.assign(items[index]!, item);
    });
    context.assign(root, context.obj({ Type: 'Outlines', First: items[0]!, Last: items.at(-1)!, Count: PDFNumber.of(items.length) }));
    catalog.set(PDFName.of('Outlines'), root);
    catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  }
}
