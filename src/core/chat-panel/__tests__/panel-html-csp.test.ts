import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, folderEntry, makeFakeHost, type Harness } from './panel-manager-harness';

function cspOf(html: string): string {
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  if (csp === undefined) throw new Error('no CSP meta tag in the panel HTML');
  return csp.replace(/'nonce-[^']+'/, "'nonce-<nonce>'");
}

let harness: Harness | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  harness?.dispose();
  harness = undefined;
});

describe('chat panel CSP worker-src', () => {
  it('appends worker-src only for a host that supplies it', () => {
    harness = createHarness([folderEntry('/ws')]);
    const host = Object.assign(makeFakeHost(), { cspSource: 'app://damocles', workerSrc: 'app://damocles' });

    expect(cspOf(harness.manager.getHtmlContent(host))).toBe(
      "default-src 'none'; style-src app://damocles 'unsafe-inline'; script-src 'nonce-<nonce>' 'wasm-unsafe-eval'; font-src app://damocles; img-src app://damocles data: blob: https:; form-action 'none'; worker-src app://damocles;",
    );
  });

  it("starts the page in the language the host's device views render in", () => {
    harness = createHarness([folderEntry('/ws')], { languagePreference: (clientId) => (clientId === 'device-2' ? 'el' : 'en') });
    const host = Object.assign(makeFakeHost(), { clientId: 'device-2' });

    expect(harness.manager.getHtmlContent(host)).toContain('<html lang="el">');
  });

  it('leaves worker-src out when the host supplies none', () => {
    harness = createHarness([folderEntry('/ws')]);

    expect(cspOf(harness.manager.getHtmlContent(makeFakeHost()))).not.toContain('worker-src');
  });

  // A predictable nonce lets injected markup carry a script the CSP admits.
  it('draws the script nonce from a cryptographic source, not Math.random', () => {
    harness = createHarness([folderEntry('/ws')]);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const nonceOf = (html: string): string | undefined => /'nonce-([^']+)'/.exec(html)?.[1];

    const first = nonceOf(harness.manager.getHtmlContent(makeFakeHost()));
    const second = nonceOf(harness.manager.getHtmlContent(makeFakeHost()));

    expect(first).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(second).not.toBe(first);
  });
});
