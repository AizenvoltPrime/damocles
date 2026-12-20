// What a page folder served to a view or a browser may load and run (docs/invariants.md "Design mode", "Artifacts"). Desktop main
// imports it (MAIN_CORE_IMPORTS), so it imports nothing but types.
import type { DesignFidelity } from '../../shared/types/design';

/**
 * none: no script runs; interactive: the page's own and inline scripts; always: an artifact's, which also need eval, workers and
 * media; standalone: an artifact's standalone page, whose files are inlined as data URLs.
 */
export type ServedScripts = 'none' | 'interactive' | 'always' | 'standalone';

/** A standalone page's policy, which its meta element carries too: inline and data: sources only, no connection, frame, form post or base change. */
export const STANDALONE_CSP: string = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:",
  "style-src 'unsafe-inline' data:",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  'worker-src blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export interface ServePolicy {
  readonly scripts: ServedScripts;
}

/** The served types by lower-case extension; any other extension is a 404. */
const SERVED_TYPES: ReadonlyMap<string, string> = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['avif', 'image/avif'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['svg', 'image/svg+xml'],
  ['woff', 'font/woff'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf'],
  ['ico', 'image/x-icon'],
  ['txt', 'text/plain; charset=utf-8'],
]);

/** The Content-Type a page folder's file is served with, by its name's extension; undefined for a type that is never served. */
export function servedContentType(relPath: string): string | undefined {
  const name = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? SERVED_TYPES.get(name.slice(dot + 1).toLowerCase()) : undefined;
}

/** A design's policy: only an interactive design runs scripts, so a static one or one with no fidelity decision runs none. */
export function designServePolicy(fidelity: DesignFidelity | null): DesignServePolicy {
  return { scripts: fidelity === 'interactive' ? 'interactive' : 'none' };
}

export interface DesignServePolicy extends ServePolicy {
  readonly scripts: 'none' | 'interactive';
}

/**
 * A standalone design page's meta policy: its preview's (servedCsp) with inline and data: sources where the preview has its own
 * origin, so the page runs what its preview ran and reaches nothing; frame-ancestors is left out, since a meta policy ignores it.
 */
export function standaloneDesignCsp({ scripts }: DesignServePolicy): string {
  return [
    "default-src 'none'",
    scripts === 'interactive' ? "script-src 'unsafe-inline' data:" : "script-src 'none'",
    "style-src 'unsafe-inline' data:",
    'img-src data: blob:',
    'font-src data:',
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** The served Content-Security-Policy; a view adds its own sandbox directive. */
export function servedCsp({ scripts }: ServePolicy): string {
  // header and meta policies both apply, so the header allows what the page's meta does; frame-ancestors and sandbox work only
  // here, and the sandbox without allow-same-origin gives each served page an origin of its own
  if (scripts === 'standalone') return `${STANDALONE_CSP}; frame-ancestors 'none'; sandbox allow-scripts allow-downloads allow-modals`;
  const always = scripts === 'always';
  return [
    "default-src 'none'",
    always ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'" : scripts === 'interactive' ? "script-src 'self' 'unsafe-inline'" : "script-src 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    ...(always ? ["media-src 'self' data: blob:", "worker-src 'self' blob:"] : []),
    "connect-src 'none'",
    "frame-src 'none'",
    ...(always ? [] : ["worker-src 'none'"]),
    "frame-ancestors 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** The headers of every response a page folder's server sends, refusals included. */
export function servedHeaders(policy: ServePolicy): Record<string, string> {
  return {
    'Content-Security-Policy': servedCsp(policy),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
  };
}
