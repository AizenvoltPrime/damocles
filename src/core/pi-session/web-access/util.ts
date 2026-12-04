import { parseHTML } from 'linkedom';

interface TextNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly nodeValue: string | null;
  readonly childNodes: ArrayLike<TextNode>;
}

const HIDDEN_ELEMENTS: ReadonlySet<string> = new Set(['SCRIPT', 'STYLE']);

/** The text of `root` outside script and style elements, a space at each element's start and end, whitespace collapsed. */
export function visibleText(root: TextNode | null | undefined): string {
  const parts: string[] = [];
  // null marks an element's end
  const stack: (TextNode | null)[] = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || node === undefined) parts.push(' ');
    else if (node.nodeType === 3) parts.push(node.nodeValue ?? '');
    else if (!HIDDEN_ELEMENTS.has(node.nodeName.toUpperCase())) {
      parts.push(' ');
      stack.push(null, ...Array.from(node.childNodes).reverse());
    }
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

interface ParsedDocument {
  readonly body: TextNode & { innerHTML: string };
  querySelectorAll(selector: string): ArrayLike<unknown>;
}

/** An HTML document parsed by linkedom; its typings assume the DOM lib, which core builds without. */
export function parsedHtml(html: string): ParsedDocument {
  return (parseHTML(html) as unknown as { document: ParsedDocument }).document;
}

/** The visible text of an HTML fragment, parsed as a browser parses it. */
export function htmlText(html: string): string {
  const document = parsedHtml('<!doctype html><html><body></body></html>');
  document.body.innerHTML = html;
  return visibleText(document.body);
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes character references in one pass, so `&amp;lt;` becomes `&lt;`; one past U+10FFFF or with an unknown name stays as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (raw, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name] ?? raw;
    const code = dec !== undefined ? Number(dec) : parseInt(hex ?? '', 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}

/** Normalize any thrown value to a message string. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `err` is (or reads as) an abort — used to report a clean "Aborted" instead of a raw message. */
export function isAbortError(err: unknown): boolean {
  return errorMessage(err).toLowerCase().includes('abort');
}

/**
 * Run `fn` with a signal that aborts after `timeoutMs` OR when the caller's `signal` aborts, cleaning up
 * the timer and listener afterward. Consolidates the identical timeout/abort scaffold the web-access
 * fetchers each need. `fn` receives the combined signal to pass to its fetch; it owns its own error
 * handling (this helper only manages the lifetime of the timeout + linked abort).
 */
export async function withTimeout<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort);
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight at once, preserving input order in the result.
 * Replaces the `p-limit` dependency the upstream used (one fewer bundled package + its transitive
 * `yocto-queue`). Each task settles independently — `fn` is responsible for its own error handling so
 * one rejection never aborts the batch.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
