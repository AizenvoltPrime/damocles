// PDF merge worker messages, shared by main and the worker thread; no electron or pdf-lib import, so main's bundle stays
// without pdf-lib.

/** The merged document's title, its language as a BCP 47 tag, and its creation and modification time in ms since the epoch. */
export interface MergeMeta {
  readonly title: string;
  readonly language: string;
  readonly date: number;
}

/** Bytes of each piece of the saved PDF the worker sends; main asks for the next only once it wrote one. */
export const MERGE_CHUNK_BYTES: number = 4 * 1024 * 1024;

/**
 * main → worker, one at a time, each answered but `open`. open: first, with the merged PDF's bound; page: one printed page PDF,
 * transferred, whose first page is copied with `bookmark` as its outline entry and its box set to `width` × `height` CSS px;
 * save: the outline and metadata, then the save; chunk: the next piece of the saved PDF.
 */
export type MergeRequest =
  | { readonly t: 'open'; readonly maxBytes: number }
  | { readonly t: 'page'; readonly pdf: Uint8Array; readonly bookmark: string; readonly width: number; readonly height: number }
  | ({ readonly t: 'save' } & MergeMeta)
  | { readonly t: 'chunk' };

/**
 * worker → main. added: the page is copied; saved: the PDF is saved, `size` bytes; chunk: the next piece, transferred; end: no
 * piece is left; refused: the pages or the saved PDF passed the bound; failed: a page was not a PDF it could read, or the save threw.
 */
export type MergeReply =
  | { readonly t: 'added' }
  | { readonly t: 'saved'; readonly size: number }
  | { readonly t: 'chunk'; readonly bytes: Uint8Array }
  | { readonly t: 'end' }
  | { readonly t: 'refused' }
  | { readonly t: 'failed'; readonly message: string };

// Characters of a failure message main takes from the worker.
export const MAX_MERGE_MESSAGE_CHARS = 1000;

/** A reply of the worker's, or undefined when it is outside the contract. */
export function parseMergeReply(raw: unknown): MergeReply | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const reply = raw as Record<string, unknown>;
  switch (reply['t']) {
    case 'added':
    case 'end':
    case 'refused':
      return { t: reply['t'] };
    case 'saved':
      return typeof reply['size'] === 'number' && Number.isSafeInteger(reply['size']) && reply['size'] >= 1 ? { t: 'saved', size: reply['size'] } : undefined;
    case 'chunk':
      return reply['bytes'] instanceof Uint8Array && reply['bytes'].byteLength > 0 && reply['bytes'].byteLength <= MERGE_CHUNK_BYTES ? { t: 'chunk', bytes: reply['bytes'] } : undefined;
    case 'failed':
      return typeof reply['message'] === 'string' ? { t: 'failed', message: reply['message'].slice(0, MAX_MERGE_MESSAGE_CHARS) } : undefined;
    default:
      return undefined;
  }
}
