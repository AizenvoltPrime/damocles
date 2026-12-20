import type { WebContents } from 'electron';

/** The theme sheet insertCSS put in a view's current document, and its text. */
export interface InsertedSheet {
  readonly key: string;
  readonly css: string;
}

/**
 * Brings a document's theme sheet to `css`. The same text keeps the inserted sheet; other text goes in before the previous
 * sheet comes out, so the page never shows unthemed between them. A caller runs one call at a time per view.
 */
export async function replaceThemeSheet(contents: Pick<WebContents, 'insertCSS' | 'removeInsertedCSS'>, previous: InsertedSheet | undefined, css: string): Promise<InsertedSheet> {
  if (previous?.css === css) return previous;
  const key = await contents.insertCSS(css, { cssOrigin: 'author' });
  if (previous !== undefined) await contents.removeInsertedCSS(previous.key);
  return { key, css };
}
