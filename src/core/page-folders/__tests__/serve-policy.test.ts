import { describe, expect, it } from 'vitest';
import { designServePolicy, servedContentType, servedCsp, servedHeaders, STANDALONE_CSP, standaloneDesignCsp } from '../serve-policy';

describe('the page folder serve policy', () => {
  it('serves the allowlisted types by extension, in any case, and nothing else', () => {
    expect(servedContentType('screens/S1-contacts.html')).toBe('text/html; charset=utf-8');
    expect(servedContentType('tokens.css')).toBe('text/css; charset=utf-8');
    expect(servedContentType('variants/a/app.js')).toBe('text/javascript; charset=utf-8');
    expect(servedContentType('assets/chart.mjs')).toBe('text/javascript; charset=utf-8');
    expect(servedContentType('manifest.json')).toBe('application/json; charset=utf-8');
    expect(servedContentType('assets/LOGO.PNG')).toBe('image/png');
    expect(servedContentType('assets/photo.jpg')).toBe('image/jpeg');
    expect(servedContentType('assets/a.webp')).toBe('image/webp');
    expect(servedContentType('assets/photo.avif')).toBe('image/avif');
    expect(servedContentType('assets/a.gif')).toBe('image/gif');
    expect(servedContentType('assets/icon.svg')).toBe('image/svg+xml');
    expect(servedContentType('assets/Inter.woff')).toBe('font/woff');
    expect(servedContentType('assets/Inter.woff2')).toBe('font/woff2');
    expect(servedContentType('assets/Inter.ttf')).toBe('font/ttf');
    expect(servedContentType('assets/Inter.otf')).toBe('font/otf');
    expect(servedContentType('assets/favicon.ico')).toBe('image/x-icon');
    expect(servedContentType('notes.txt')).toBe('text/plain; charset=utf-8');
    // ImportAsset saves a JPEG as .jpg, the one JPEG name every app version serves.
    for (const refused of ['design.md', 'screens/S1.journey.spec.ts', 'assets/photo.jpeg', 'a.htm', 'a.xhtml', 'a.wasm', 'a.map', 'a.pdf', 'Makefile', '.html', 'assets/.png', 'a.html.exe', 'dir.html/']) {
      expect(servedContentType(refused), refused).toBeUndefined();
    }
  });

  it('runs scripts only for an interactive design: static and no fidelity decision get script-src none', () => {
    const shared = "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";
    expect(servedCsp(designServePolicy('interactive'))).toBe(`default-src 'none'; script-src 'self' 'unsafe-inline'; ${shared}`);
    expect(servedCsp(designServePolicy('static'))).toBe(`default-src 'none'; script-src 'none'; ${shared}`);
    expect(designServePolicy(null)).toEqual(designServePolicy('static'));
  });

  it('runs an artifact page always, with eval, wasm, media and workers from itself, and nothing from the network', () => {
    expect(servedCsp({ scripts: 'always' })).toBe(
      "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
      + "font-src 'self' data:; media-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'none'; frame-src 'none'; frame-ancestors 'none'; "
      + "form-action 'none'; base-uri 'none'",
    );
  });

  it('sends the CSP and the security headers', () => {
    expect(servedHeaders({ scripts: 'none' })).toEqual({
      'Content-Security-Policy': servedCsp({ scripts: 'none' }),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    expect(servedHeaders({ scripts: 'always' })['Content-Security-Policy']).toBe(servedCsp({ scripts: 'always' }));
  });

  it('gives a standalone design page its preview\'s policy with inline and data: sources in place of its own origin, never eval', () => {
    const shared = "style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";
    expect(standaloneDesignCsp(designServePolicy('interactive'))).toBe(`default-src 'none'; script-src 'unsafe-inline' data:; ${shared}`);
    expect(standaloneDesignCsp(designServePolicy('static'))).toBe(`default-src 'none'; script-src 'none'; ${shared}`);
    expect(standaloneDesignCsp(designServePolicy(null))).toBe(standaloneDesignCsp(designServePolicy('static')));
    for (const fidelity of ['interactive', 'static'] as const) {
      const csp = standaloneDesignCsp(designServePolicy(fidelity));
      expect(csp).not.toMatch(/eval|'self'|frame-ancestors|sandbox/);
      // each directive the preview's policy has, the standalone one has too, but frame-ancestors, which a meta policy ignores
      const directives = (policy: string): string[] => policy.split('; ').map((directive) => directive.split(' ')[0]!);
      expect(directives(csp)).toEqual(directives(servedCsp(designServePolicy(fidelity))).filter((name) => name !== 'frame-ancestors'));
    }
  });

  // the header and the page's meta policy both apply, so the header must allow the page's inlined data: scripts and styles
  it('serves a standalone page under its meta policy plus a sandbox with no shared origin', () => {
    const csp = servedCsp({ scripts: 'standalone' });
    expect(csp).toBe(`${STANDALONE_CSP}; frame-ancestors 'none'; sandbox allow-scripts allow-downloads allow-modals`);
    const directives = new Map(csp.split('; ').map((directive) => [directive.split(' ')[0], directive]));
    expect(directives.get('script-src')).toContain('data:');
    expect(directives.get('style-src')).toContain('data:');
    expect(directives.get('connect-src')).toBe("connect-src 'none'");
    expect(directives.get('sandbox')).not.toContain('allow-same-origin');
  });
});
