// What an open artifact tab's page throws after its first load (docs/artifacts.md "The tab"): console errors, uncaught
// exceptions and the artifact scheme's 404s, held per tab for the shell's error bar until Fix with agent or Dismiss.
import { MAX_CONSOLE_ERRORS, MAX_CONSOLE_LINE_CHARS, type ArtifactFixAnswer } from '../../../shared/artifact-check';
import type { LocalizedText } from '../../../shared/localized-text';
import { boundedVisible } from '../../../shared/visible-text';
// the leaf module: the page-views facade loads electron, which this file's tests and artifact-check-parse.ts's do not mock
import { pageRequestPath } from '../page-views/request-path';
import type { ArtifactChat } from './artifact-tabs';

// Chromium's console line for a failed subresource names no path; main reports each scheme 404 itself (missingAssetLine).
const CHROMIUM_NOT_FOUND = 'Failed to load resource: the server responded with a status of 404';

/**
 * Page text through visibleText, cut to `max` between pieces. Each unit of the text shows as at least one, so the first 2 ×
 * `max` units are all the cut can reach; the rest is never scanned.
 */
export const shownPageText = (text: string, max: number): string => boundedVisible(text.slice(0, 2 * max), max);

/** A page's console or exception text as a held line: shown controls escaped, cut to MAX_CONSOLE_LINE_CHARS. */
export const consoleLine = (text: string): string => shownPageText(text, MAX_CONSOLE_LINE_CHARS);

/** A console error the page logged that main holds: every one but Chromium's pathless 404 line, which missingAssetLine replaces. */
export const keptConsoleError = (text: string): boolean => !text.startsWith(CHROMIUM_NOT_FOUND);

/** The line for an artifact scheme request answered 404: the path the page asked for, decoded as the scheme decodes it, never the view's token. */
export const missingAssetLine = (url: URL): string => `Failed to load ${pageRequestPath(url) ?? url.pathname.slice(1)}: not found (404)`;

export interface ArtifactConsoleDeps {
  // artifacts.fixWithAgent on the tab's host chat's own core
  readonly fixWithAgent: (chat: ArtifactChat, artifactId: string, lines: readonly string[]) => Promise<ArtifactFixAnswer>;
  // the core refused (the chat may no longer open the artifact); the user hears why and the lines stay
  readonly refused: (text: LocalizedText) => void;
  // a tab's held errors changed; the shell's tabs are published again
  readonly changed: (tabId: string) => void;
}

interface Held {
  // the tab's page finished its first load; only errors after it are held
  armed: boolean;
  lines: string[];
  id: number;
}

export class ArtifactConsole {
  private readonly deps: ArtifactConsoleDeps;
  private readonly tabs = new Map<string, Held>();
  private ids = 0;

  constructor(deps: ArtifactConsoleDeps) {
    this.deps = deps;
  }

  /** A load of the tab's page finished; from the first, its errors are held. */
  loaded(tabId: string): void {
    this.heldOf(tabId).armed = true;
  }

  /** The page logged a console error or threw; a full bar takes no more until it clears. */
  error(tabId: string, text: string): void {
    const held = this.heldOf(tabId);
    if (!held.armed || held.lines.length >= MAX_CONSOLE_ERRORS || !keptConsoleError(text)) return;
    held.lines.push(consoleLine(text));
    held.id = ++this.ids;
    this.deps.changed(tabId);
  }

  /** A request of the page's own scheme answered 404: the asset it names is missing. */
  missing(tabId: string, url: URL): void {
    this.error(tabId, missingAssetLine(url));
  }

  /** The bar's lines and their id; undefined while none are held. */
  errorsOf(tabId: string): { readonly id: number; readonly lines: readonly string[] } | undefined {
    const held = this.tabs.get(tabId);
    return held && held.lines.length > 0 ? { id: held.id, lines: [...held.lines] } : undefined;
  }

  /** Dismiss: the held lines go; errors after it show the bar again. */
  dismiss(tabId: string): void {
    const held = this.tabs.get(tabId);
    if (!held || held.lines.length === 0) return;
    held.lines = [];
    this.deps.changed(tabId);
  }

  /** Fix with agent: the held lines go to the host chat's core, and only the lines it took leave the bar. */
  async fix(tabId: string, chat: ArtifactChat, artifactId: string): Promise<void> {
    const held = this.tabs.get(tabId);
    const lines = held ? [...held.lines] : [];
    if (!held || lines.length === 0) return;
    const answer = await this.deps.fixWithAgent(chat, artifactId, lines);
    if ('refused' in answer) {
      this.deps.refused(answer.refused);
      return;
    }
    // errors that arrived while the call ran stay, under a new id; a Dismiss meanwhile already took the sent ones
    if (lines.every((line, at) => held.lines[at] === line)) held.lines = held.lines.slice(lines.length);
    if (held.lines.length > 0) held.id = ++this.ids;
    this.deps.changed(tabId);
  }

  /** The tab closed. */
  drop(tabId: string): void {
    this.tabs.delete(tabId);
  }

  private heldOf(tabId: string): Held {
    let held = this.tabs.get(tabId);
    if (!held) {
      held = { armed: false, lines: [], id: 0 };
      this.tabs.set(tabId, held);
    }
    return held;
  }
}
