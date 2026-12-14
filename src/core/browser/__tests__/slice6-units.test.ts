import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { promises as fsp } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BrowserService, type BrowserAgentScope } from '../index';
import { createFakePlatform, type FakePlatform } from '../../../__mocks__/fake-platform';
import type { SettingsStore } from '../../../platform/settings-store';
import { buildBrowserPiTools } from '../../pi-session/tools/browser-tools';

/**
 * Pure unit tests for Slice-6 BrowserIntercept logic that needs NO real browser. Each test drives the
 * REAL BrowserService (its real addInterceptRule/listInterceptRules/clearInterceptRules and the real
 * route handler it builds) against an injected FAKE Playwright context that records route/unroute calls,
 * plus a fake `route` object whose abort/continue/fulfill/fallback are spied. This proves the
 * coexistence design: every action path terminates in EXACTLY ONE terminal (no hung requests).
 */

type RouteHandler = (route: unknown) => Promise<void>;

/** A fake Playwright BrowserContext that records route()/unroute() calls (pattern + handler). */
function fakeContext() {
  const routeCalls: { pattern: string; handler: RouteHandler }[] = [];
  const unrouteCalls: { pattern: string; handler: RouteHandler }[] = [];
  const context = {
    route: (pattern: string, handler: RouteHandler) => { routeCalls.push({ pattern, handler }); },
    unroute: (pattern: string, handler: RouteHandler) => { unrouteCalls.push({ pattern, handler }); },
  };
  return { context, routeCalls, unrouteCalls };
}

// The page serviceWith's chat owns; fakeRoute's requests come from it unless told otherwise.
const CHAT_PAGE = { name: 'chat page' };

/** A fake Playwright Route whose four terminals are counting spies; request().headers() and url() are fixed. */
function fakeRoute(requestHeaders: Record<string, string> = { 'x-existing': '1' }, page: unknown = CHAT_PAGE, url = 'https://site.example/api/data') {
  const calls = { abort: 0, abortCodes: [] as Array<string | undefined>, continue: [] as unknown[], fulfill: [] as unknown[], fallback: 0 };
  const route = {
    abort: async (code?: string) => { calls.abort++; calls.abortCodes.push(code); },
    continue: async (opts?: unknown) => { calls.continue.push(opts); },
    fulfill: async (opts?: unknown) => { calls.fulfill.push(opts); },
    fallback: async () => { calls.fallback++; },
    request: () => ({ headers: () => requestHeaders, url: () => url, frame: () => ({ page: () => page }) }),
  };
  return { route, calls };
}

/** Total number of terminal calls across all four terminals (must be exactly 1 per handler run). */
function terminalCount(calls: { abort: number; continue: unknown[]; fulfill: unknown[]; fallback: number }): number {
  return calls.abort + calls.continue.length + calls.fulfill.length + calls.fallback;
}

/** A service over `context` and one chat's scope, whose chat owns CHAT_PAGE. */
function serviceWith(context: unknown): { service: BrowserService; scope: BrowserAgentScope } {
  const platform = createFakePlatform();
  const service = new BrowserService(platform);
  (service as unknown as { context: unknown }).context = context;
  const chat = platform.window.createPanel({ kind: 'chat', title: 'chat', localResourceRoots: [] });
  // registering a real page here would need a CDP session; the chat-isolation tests below register real pages
  (service as unknown as { pageChat: (page: unknown) => unknown }).pageChat = (page) => (page === CHAT_PAGE ? chat : undefined);
  return { service, scope: service.chatScope(chat) };
}

describe('Slice 6 — intercept handler terminals (exactly one, never hangs)', () => {
  it('block → route.abort() (and nothing else)', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({ pattern: '**/tracker.png', action: 'block' });
    const { route, calls } = fakeRoute();
    await routeCalls[0]!.handler(route);
    expect(calls.abort).toBe(1);
    expect(terminalCount(calls)).toBe(1);
  });

  it('fulfill → route.fulfill({status,headers,body}) (and nothing else)', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({
      pattern: '**/api/data',
      action: 'fulfill',
      fulfill: { status: 201, headers: { 'content-type': 'application/json' }, body: '{"mock":true}' },
    });
    const { route, calls } = fakeRoute();
    await routeCalls[0]!.handler(route);
    expect(calls.fulfill).toHaveLength(1);
    expect(calls.fulfill[0]).toEqual({ status: 201, headers: { 'content-type': 'application/json' }, body: '{"mock":true}' });
    expect(terminalCount(calls)).toBe(1);
  });

  it('continue + modify.headers → route.continue() with MERGED headers (existing preserved, overrides applied)', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({
      pattern: '**/api/**',
      action: 'continue',
      modify: { headers: { 'x-added': 'yes', 'x-existing': 'overridden' } },
    });
    const { route, calls } = fakeRoute({ 'x-existing': '1', 'x-keep': 'k' });
    await routeCalls[0]!.handler(route);
    expect(calls.continue).toHaveLength(1);
    expect(calls.continue[0]).toEqual({ headers: { 'x-existing': 'overridden', 'x-keep': 'k', 'x-added': 'yes' } });
    expect(terminalCount(calls)).toBe(1);
  });

  it('continue with NO modify (pure let-through) → route.fallback() so Patchright\'s route still runs', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({ pattern: '**/*.js', action: 'continue' });
    const { route, calls } = fakeRoute();
    await routeCalls[0]!.handler(route);
    expect(calls.fallback).toBe(1);
    expect(terminalCount(calls)).toBe(1);
  });

  it('a terminal that throws falls back (never-hang guard) — still exactly one settled terminal', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({ pattern: '**/tracker.png', action: 'block' });
    // abort() throws → the catch calls fallback() so the request proceeds instead of hanging.
    let fellBack = 0;
    const route = {
      abort: async () => { throw new Error('boom'); },
      continue: async () => {},
      fulfill: async () => {},
      fallback: async () => { fellBack++; },
      request: () => ({ headers: () => ({}), url: () => 'https://site.example/tracker.png', frame: () => ({ page: () => CHAT_PAGE }) }),
    };
    await routeCalls[0]!.handler(route);
    expect(fellBack).toBe(1);
  });
});

describe('Slice 6 — registry lifecycle (route/unroute + redaction)', () => {
  it('addInterceptRule registers on the context with the rule pattern and returns an id', () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    const id = scope.addInterceptRule({ pattern: '**/*.png', action: 'block' });
    expect(id).toMatch(/^ir_/);
    expect(routeCalls).toHaveLength(1);
    expect(routeCalls[0]!.pattern).toBe('**/*.png');
  });

  it('addInterceptRule throws when the context is null (browser not connected)', () => {
    const { scope } = serviceWith(null); // the browser is not connected
    expect(() => scope.addInterceptRule({ pattern: '**/*.png', action: 'block' })).toThrow(/not connected/i);
  });

  it('rejects an over-broad pattern for block/fulfill but allows it for continue', () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    for (const pattern of ['**', '*', '**/*', '*://*/*']) {
      expect(() => scope.addInterceptRule({ pattern, action: 'block' })).toThrow(/over-broad/i);
      expect(() =>
        scope.addInterceptRule({ pattern, action: 'fulfill', fulfill: { status: 204 } }),
      ).toThrow(/over-broad/i);
    }
    // A pass-through (continue) rule may legitimately target everything (e.g. a header injector).
    const id = scope.addInterceptRule({ pattern: '**', action: 'continue', modify: { headers: { 'x-a': '1' } } });
    expect(id).toMatch(/^ir_/);
    // A specific block pattern is still accepted.
    expect(() => scope.addInterceptRule({ pattern: '**/tracker.png', action: 'block' })).not.toThrow();
    expect(routeCalls.some((c) => c.pattern === '**/tracker.png')).toBe(true);
  });
});

/**
 * Slice 5 / S4 — the over-broad predicate, exercised through the PUBLIC `addInterceptRule`.
 *
 * The defect this closes: the old predicate stripped only wildcard/separator characters WITHOUT first
 * removing the scheme, so `https://**` reduced to the non-empty string `"https"` and PASSED. A
 * `block` rule on it then aborted every HTTPS request on the
 * page — precisely the outcome the guard exists to prevent. Scheme-prefixed catch-alls are therefore
 * the load-bearing cases here, not the bare `**` the old test already covered.
 */
describe('Slice 5 — over-broad intercept patterns (S4)', () => {
  // Every one of these matches effectively every request. `://**` and `https://**` are the S4 regression
  // cases; `HTTP://*` pins the case-insensitivity of the scheme strip.
  // Every one of these matches effectively every request. The brace-group rows are the second
  // regression: a source-text strip cannot see them because `{`, `}` and `,` survive it, yet the real
  // glob compiler turns `{**}` into `^((.*))$` and `{**,*}` into `^((.*)|([^/]*))$` — both universal.
  // Judging the COMPILED pattern against probe URLs is what closes that class rather than one spelling.
  const OVER_BROAD = [
    '**', '*', '**/*', '://**', 'https://**', 'HTTP://*', '*://*/*',
    '{**}', '{**,*}', '{*,**}', '**{}', '**/**', '{https://**,http://**}',
    '/.*/', // regex-literal notation is compiled and tested the same way, so it is not a way around
  ];
  // Real, useful patterns that must keep working — the positive control. If the predicate over-corrects
  // (e.g. strips the scheme AND the host), these start throwing and the guard becomes unusable.
  const ALLOWED = [
    '**/tracker.png', '**/*.png', 'https://api.example.com/**',
    // A brace group is a legitimate, useful pattern — the guard must reject what it MATCHES, not the
    // notation. Rejecting braces wholesale would be an over-correction that breaks real rules.
    '{**/*.png,**/*.jpg}', '/example\\.com\\/api/',
  ];

  for (const pattern of OVER_BROAD) {
    it(`refuses "${pattern}" for BOTH block and fulfill, naming it as over-broad`, () => {
      const { context, routeCalls } = fakeContext();
      const { scope } = serviceWith(context);

      expect(() => scope.addInterceptRule({ pattern, action: 'block' })).toThrow(/over-broad/i);
      expect(() => scope.addInterceptRule({ pattern, action: 'fulfill', fulfill: { status: 204 } })).toThrow(/over-broad/i);
      // The message names the offending pattern and the action, so the agent can act on it.
      let message = '';
      try { scope.addInterceptRule({ pattern, action: 'block' }); } catch (err) { message = (err as Error).message; }
      expect(message).toContain(pattern);
      expect(message).toContain('block');

      // A refused rule leaves NOTHING behind: no route registered, no registry entry.
      expect(routeCalls).toHaveLength(0);
      expect(scope.listInterceptRules()).toHaveLength(0);
    });
  }

  for (const pattern of ALLOWED) {
    it(`still accepts the narrow pattern "${pattern}" for block and fulfill`, () => {
      const { context, routeCalls } = fakeContext();
      const { scope } = serviceWith(context);

      expect(() => scope.addInterceptRule({ pattern, action: 'block' })).not.toThrow();
      expect(() => scope.addInterceptRule({ pattern, action: 'fulfill', fulfill: { status: 200 } })).not.toThrow();
      expect(scope.listInterceptRules()).toHaveLength(2);
      expect(routeCalls.map((c) => c.pattern)).toEqual([pattern, pattern]);
    });
  }

  it('leaves the continue carve-out intact — a pass-through rule may target everything', () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    for (const pattern of OVER_BROAD) {
      expect(() =>
        scope.addInterceptRule({ pattern, action: 'continue', modify: { headers: { 'x-a': '1' } } }),
      ).not.toThrow();
    }
    expect(scope.listInterceptRules()).toHaveLength(OVER_BROAD.length);
  });

  it('the S4 regression case specifically: a block on "https://**" no longer registers a route', () => {
    // Guarding the exact defect. Before the fix this call SUCCEEDED and aborted every HTTPS request.
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => scope.addInterceptRule({ pattern: 'https://**', action: 'block' })).toThrow(/over-broad/i);
    expect(routeCalls).toHaveLength(0);

    // POSITIVE CONTROL: the same scheme with a real host still registers, so the fix is not just
    // "reject anything containing a scheme".
    expect(() => scope.addInterceptRule({ pattern: 'https://ads.example.com/**', action: 'block' })).not.toThrow();
    expect(routeCalls.map((c) => c.pattern)).toEqual(['https://ads.example.com/**']);
  });

  it('surfaces the over-broad refusal through the BrowserIntercept tool as an error, not a silent no-op', async () => {
    type ToolLike = { name: string; execute: (id: string, input: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> };
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const built = buildBrowserPiTools({ pi: { defineTool: (c: unknown) => c }, scope } as never) as unknown as ToolLike[];
    const tool = new Map(built.map((t) => [t.name, t])).get('BrowserIntercept')!;

    const res = await tool.execute('t', { action: 'add', pattern: 'https://**', type: 'block' });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/over-broad/i);
    expect(scope.listInterceptRules()).toHaveLength(0);

    // POSITIVE CONTROL: a narrow pattern through the SAME tool path succeeds.
    const ok = await tool.execute('t', { action: 'add', pattern: 'https://ads.example.com/**', type: 'block' });
    expect(ok.isError).toBeFalsy();
    expect(scope.listInterceptRules()).toHaveLength(1);
  });
});

/**
 * Slice 5 / S5 — intercept header bounds. `fulfill.headers` / `modify.headers` are agent-supplied and
 * applied to every page of the chat, so a rule can reach past "mock this response" into the connection itself or
 * the shared profile's cookie jar. The bound is deliberately NARROW (contract §5): `Set-Cookie` on
 * fulfill, hop-by-hop headers on both. `Cookie`/`Authorization` on modify stay ALLOWED by design —
 * that power is documented, not closed — and the positive controls below pin that so a later
 * over-correction is caught.
 */
describe('Slice 5 — intercept header bounds (S5)', () => {
  const HOP_BY_HOP = ['Connection', 'Transfer-Encoding', 'Upgrade', 'Keep-Alive', 'Proxy-Authorization'];

  const addFulfill = (scope: BrowserAgentScope, headers: Record<string, string>) =>
    scope.addInterceptRule({ pattern: '**/api/data', action: 'fulfill', fulfill: { status: 200, headers } });
  const addModify = (scope: BrowserAgentScope, headers: Record<string, string>) =>
    scope.addInterceptRule({ pattern: '**/api/**', action: 'continue', modify: { headers } });

  it('rejects Set-Cookie in fulfill.headers, naming the header', () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => addFulfill(scope, { 'Set-Cookie': 'session=hijacked' })).toThrow(/set-cookie/i);
    // No partial registration: the rule left no route and no registry entry.
    expect(routeCalls).toHaveLength(0);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('rejects set-cookie case-insensitively (a lowercase spelling is not a bypass)', () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => addFulfill(scope, { 'set-cookie': 'a=b' })).toThrow(/set-cookie/i);
    expect(() => addFulfill(scope, { 'SET-COOKIE': 'a=b' })).toThrow(/set-cookie/i);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  for (const header of HOP_BY_HOP) {
    it(`rejects the hop-by-hop header "${header}" in BOTH fulfill and modify`, () => {
      const { context, routeCalls } = fakeContext();
      const { scope } = serviceWith(context);

      expect(() => addFulfill(scope, { [header]: 'x' })).toThrow(new RegExp(header, 'i'));
      expect(() => addModify(scope, { [header]: 'x' })).toThrow(new RegExp(header, 'i'));

      // The message says WHERE, so the agent knows which half of the rule to fix.
      let message = '';
      try { addModify(scope, { [header]: 'x' }); } catch (err) { message = (err as Error).message; }
      expect(message).toContain(header);
      expect(message).toContain('modify.headers');

      expect(routeCalls).toHaveLength(0);
      expect(scope.listInterceptRules()).toHaveLength(0);
    });
  }

  it('rejects hop-by-hop headers case-insensitively (CONNECTION, transfer-encoding)', () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => addFulfill(scope, { CONNECTION: 'keep-alive' })).toThrow(/connection/i);
    expect(() => addModify(scope, { 'transfer-encoding': 'chunked' })).toThrow(/transfer-encoding/i);
    expect(() => addModify(scope, { 'PROXY-Authenticate': 'x' })).toThrow(/proxy-authenticate/i);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  /**
   * A deny-list that reads only the header NAME is not a deny-list. `headersObjectToArray` passes
   * these straight to `Fetch.fulfillRequest`, and `splitSetCookieHeader` downstream exists precisely
   * to split multi-value headers — so the machinery honours exactly this injection. Every row below
   * was verified ALLOWED against the name-only check, and each smuggles a header the rule above it
   * claims to forbid.
   */
  it.each([
    ['CRLF in the VALUE carrying a Set-Cookie', { 'X-Foo': 'bar\r\nSet-Cookie: session=attacker' }],
    ['CRLF in the NAME, past where the lookup reads', { 'X-Foo\r\nSet-Cookie': 'x' }],
    ['a bare LF in the value', { 'X-A': 'v\nX-Injected: 1' }],
    ['a lone CR in the value', { 'X-A': 'v\rX-Injected: 1' }],
    ['whitespace padding that defeats the name lookup', { ' Set-Cookie ': 'a=b' }],
    ['a NUL byte in the value', { 'X-Null': 'a\u0000b' }],
    ['a separator character in the name', { 'X-Foo: Set-Cookie': 'a=b' }],
    ['an empty name', { '': 'a=b' }],
  ])('rejects %s', (_label, headers) => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);

    expect(() => addFulfill(scope, headers)).toThrow();
    expect(() => addModify(scope, headers)).toThrow();
    expect(routeCalls).toHaveLength(0);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('never echoes a rejected header VALUE back to the model', () => {
    // The value is the field most likely to hold a credential, and the error text goes straight into
    // the transcript. Naming the header is actionable; repeating its value is a second leak.
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    let message = '';
    try {
      addFulfill(scope, { 'X-Foo': 'hunter2-SECRET\r\nSet-Cookie: a=b' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).not.toContain('hunter2-SECRET');
    // POSITIVE CONTROL: it still says WHICH header, so the agent can fix the rule.
    expect(message).toContain('X-Foo');
  });

  it('POSITIVE CONTROL — ordinary values with punctuation and spaces still pass', () => {
    // The syntax check must reject control characters, not everything that is not alphanumeric.
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => addFulfill(scope, {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: '*/*',
      'Cache-Control': 'no-cache, no-store, max-age=0',
      'X-Trace': 'a=1&b=2 (client)',
    })).not.toThrow();
    expect(scope.listInterceptRules()).toHaveLength(1);
  });

  it('rejects the whole rule when only ONE of several headers is forbidden', () => {
    // Validation must run before registration, not per-header mid-install: a rule with two good
    // headers and one bad one must leave NO trace.
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() =>
      addFulfill(scope, { 'content-type': 'application/json', 'X-Test': 'ok', Connection: 'close' }),
    ).toThrow(/connection/i);
    expect(routeCalls).toHaveLength(0);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('POSITIVE CONTROL — Set-Cookie is allowed on a MODIFY rule (the bound is fulfill-only, by design)', () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    // On a request, `Set-Cookie` is not the cookie-writing response header — blocking it here would be
    // an over-correction the brief explicitly does not ask for.
    expect(() => addModify(scope, { 'Set-Cookie': 'a=b' })).not.toThrow();
    expect(scope.listInterceptRules()).toHaveLength(1);
    expect(routeCalls).toHaveLength(1);
  });

  it('POSITIVE CONTROL — ordinary headers still work, including Cookie/Authorization on modify', () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    expect(() => addFulfill(scope, { 'content-type': 'application/json', 'X-Test': '1' })).not.toThrow();
    // The brief DELIBERATELY leaves these available: attaching credentials to matched requests is
    // within the agent's granted power, and the boundary is documented rather than closed.
    expect(() => addModify(scope, { Cookie: 'session=abc', Authorization: 'Bearer t', 'X-Test': '1' })).not.toThrow();
    expect(scope.listInterceptRules()).toHaveLength(2);
  });

  it('POSITIVE CONTROL — an accepted rule really is live (its handler applies the headers)', () => {
    // Proves the acceptance above is not merely "did not throw": the registered handler runs and
    // merges the allowed headers onto the request.
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    addModify(scope, { Authorization: 'Bearer t' });
    const { route, calls } = fakeRoute({ 'x-existing': '1' });
    return routeCalls[0]!.handler(route).then(() => {
      expect(calls.continue[0]).toEqual({ headers: { 'x-existing': '1', Authorization: 'Bearer t' } });
    });
  });

  it('surfaces the header refusal through the BrowserIntercept tool as an error', async () => {
    type ToolLike = { name: string; execute: (id: string, input: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> };
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const built = buildBrowserPiTools({ pi: { defineTool: (c: unknown) => c }, scope } as never) as unknown as ToolLike[];
    const tool = new Map(built.map((t) => [t.name, t])).get('BrowserIntercept')!;

    const res = await tool.execute('t', {
      action: 'add', pattern: '**/api/data', type: 'fulfill', status: 200, headers: { 'Set-Cookie': 'a=b' },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/set-cookie/i);
    expect(scope.listInterceptRules()).toHaveLength(0);

    const hop = await tool.execute('t', {
      action: 'add', pattern: '**/api/**', type: 'modify', headers: { Connection: 'close' },
    });
    expect(hop.isError).toBe(true);
    expect(hop.content[0]!.text).toMatch(/connection/i);
    expect(scope.listInterceptRules()).toHaveLength(0);

    // POSITIVE CONTROL: an ordinary header through the SAME tool path succeeds.
    const ok = await tool.execute('t', {
      action: 'add', pattern: '**/api/**', type: 'modify', headers: { 'X-Test': '1' },
    });
    expect(ok.isError).toBeFalsy();
    expect(scope.listInterceptRules()).toHaveLength(1);
  });

  it('documents the chat-wide trust boundary in the BrowserIntercept description', () => {
    type ToolLike = { name: string; description: string };
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const built = buildBrowserPiTools({ pi: { defineTool: (c: unknown) => c }, scope } as never) as unknown as ToolLike[];
    const description = new Map(built.map((t) => [t.name, t])).get('BrowserIntercept')!.description;

    expect(description).toMatch(/apply only to this chat's pages, including its subagents' and team agents' pages, and end when the chat or the browser closes/);
    expect(description).toMatch(/set-cookie/i);
    expect(description).toMatch(/hop-by-hop/i);
  });

  it('clears intercept rules synchronously on context loss (session teardown)', () => {
    const { context } = fakeContext();
    const { service, scope } = serviceWith(context);
    scope.addInterceptRule({ pattern: '**/api/data', action: 'block' });
    expect(scope.listInterceptRules()).toHaveLength(1);
    // A Chrome crash fires the context 'close' event. With one editor tab per page there is no single
    // recovery panel to keep alive: the session tears down and intercept rules drop immediately (they
    // are routes on the now-dead context and must not surface as phantoms).
    const s = service as unknown as { handleContextGone: (c: unknown) => void };
    s.handleContextGone(context);
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('listInterceptRules REDACTS the fulfill body (bodyBytes only) and reports header keys', () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const secret = '{"token":"super-secret-value"}';
    scope.addInterceptRule({
      pattern: '**/api/data',
      action: 'fulfill',
      fulfill: { status: 200, headers: { 'content-type': 'application/json' }, body: secret },
    });
    scope.addInterceptRule({ pattern: '**/api/**', action: 'continue', modify: { headers: { 'x-a': '1', 'x-b': '2' } } });

    const listed = scope.listInterceptRules();
    expect(listed).toHaveLength(2);
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain('super-secret-value');
    // The raw body value is never present; only the redacted `bodyBytes` metric is exposed.
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('"body"');

    const fulfillView = listed.find((r) => r.action === 'fulfill')!;
    expect(fulfillView.status).toBe(200);
    expect(fulfillView.bodyBytes).toBe(Buffer.byteLength(secret, 'utf8'));
    expect(fulfillView.fulfillHeaderKeys).toEqual(['content-type']);

    const modifyView = listed.find((r) => r.action === 'continue')!;
    expect(modifyView.modifyHeaderKeys).toEqual(['x-a', 'x-b']);
  });

  it('clearInterceptRules calls unroute per pattern/handler and empties the registry', () => {
    const { context, routeCalls, unrouteCalls } = fakeContext();
    const { scope } = serviceWith(context);
    scope.addInterceptRule({ pattern: '**/a.png', action: 'block' });
    scope.addInterceptRule({ pattern: '**/b.png', action: 'block' });
    expect(scope.listInterceptRules()).toHaveLength(2);

    scope.clearInterceptRules();
    expect(scope.listInterceptRules()).toHaveLength(0);
    expect(unrouteCalls).toHaveLength(2);
    expect(unrouteCalls.map((c) => c.pattern)).toEqual(['**/a.png', '**/b.png']);
    // The exact handler references registered via route() are the ones unrouted (required for removal).
    expect(unrouteCalls[0]!.handler).toBe(routeCalls[0]!.handler);
    expect(unrouteCalls[1]!.handler).toBe(routeCalls[1]!.handler);
  });
});

describe('Slice 6 — BrowserIntercept tool (validation + body-size cap, no body echo)', () => {
  type ToolLike = { name: string; execute: (id: string, input: unknown) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> };
  function toolsFor(scope: BrowserAgentScope): Map<string, ToolLike> {
    const built = buildBrowserPiTools({ pi: { defineTool: (c: unknown) => c }, scope } as never) as unknown as ToolLike[];
    return new Map(built.map((t) => [t.name, t]));
  }

  it('rejects a fulfill body over the 1 MB cap (fail-loud, never truncates or echoes the body)', async () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const tool = toolsFor(scope).get('BrowserIntercept')!;
    const oversized = 'a'.repeat(1_048_576 + 1);
    const res = await tool.execute('t', { action: 'add', pattern: '**/api/data', type: 'fulfill', status: 200, body: oversized });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('exceeding');
    // The oversized body must NOT be echoed back.
    expect(res.content[0]!.text).not.toContain(oversized);
    // No rule was registered.
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('accepts a fulfill body at the 1 MB cap boundary', async () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const tool = toolsFor(scope).get('BrowserIntercept')!;
    const atCap = 'a'.repeat(1_048_576);
    const res = await tool.execute('t', { action: 'add', pattern: '**/api/data', type: 'fulfill', status: 200, body: atCap });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain('Added intercept rule');
    expect(scope.listInterceptRules()).toHaveLength(1);
  });

  it('add requires pattern + type; fulfill requires status; modify requires headers', async () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const tool = toolsFor(scope).get('BrowserIntercept')!;

    const noPattern = await tool.execute('t', { action: 'add', type: 'block' });
    expect(noPattern.isError).toBe(true);
    expect(noPattern.content[0]!.text).toContain('requires both');

    const noStatus = await tool.execute('t', { action: 'add', pattern: '**/x', type: 'fulfill' });
    expect(noStatus.isError).toBe(true);
    expect(noStatus.content[0]!.text).toContain('status');

    const noHeaders = await tool.execute('t', { action: 'add', pattern: '**/x', type: 'modify' });
    expect(noHeaders.isError).toBe(true);
    expect(noHeaders.content[0]!.text).toContain('headers');

    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('add → list → clear round-trip through the tool (list is redacted, clear reports the count)', async () => {
    const { context } = fakeContext();
    const { scope } = serviceWith(context);
    const tool = toolsFor(scope).get('BrowserIntercept')!;

    const emptyList = await tool.execute('t', { action: 'list' });
    expect(emptyList.content[0]!.text).toBe('No intercept rules.');

    await tool.execute('t', { action: 'add', pattern: '**/*.png', type: 'block' });
    await tool.execute('t', { action: 'add', pattern: '**/api/data', type: 'fulfill', status: 200, body: '{"secret":"xyz"}' });

    const list = await tool.execute('t', { action: 'list' });
    const listText = list.content[0]!.text!;
    expect(listText).toContain('Intercept rules (2)');
    expect(listText).toContain('block');
    expect(listText).toContain('bodyBytes=');
    expect(listText).not.toContain('secret');

    const clear = await tool.execute('t', { action: 'clear' });
    expect(clear.content[0]!.text).toBe('Cleared 2 intercept rule(s).');
    expect(scope.listInterceptRules()).toHaveLength(0);
  });

  it('modify maps to a continue rule with modify.headers', async () => {
    const { context, routeCalls } = fakeContext();
    const { scope } = serviceWith(context);
    const tool = toolsFor(scope).get('BrowserIntercept')!;
    const res = await tool.execute('t', { action: 'add', pattern: '**/api/**', type: 'modify', headers: { 'x-trace': 'abc' } });
    expect(res.isError).toBeFalsy();
    const rule = scope.listInterceptRules()[0]!;
    expect(rule.action).toBe('continue');
    expect(rule.modifyHeaderKeys).toEqual(['x-trace']);
    // The registered handler merges headers on continue.
    const { route, calls } = fakeRoute({ 'x-existing': '1' });
    await routeCalls[0]!.handler(route);
    expect(calls.continue[0]).toEqual({ headers: { 'x-existing': '1', 'x-trace': 'abc' } });
  });
});

describe('intercept rules belong to the chat that added them', () => {
  const session = { on: () => {}, send: async () => ({}), detach: async () => {} };
  const fakePage = (): object => ({ on: () => {}, url: () => 'about:blank', opener: async () => null, isClosed: () => false, close: async () => {} });

  /** Two chats over one fake context whose pages register for real (registerPage with a fake CDP session). */
  function twoChats(newCDPSession: (page?: unknown) => Promise<unknown> = async () => session) {
    const { context, routeCalls, unrouteCalls } = fakeContext();
    const platform = createFakePlatform();
    const service = new BrowserService(platform);
    (service as unknown as { context: unknown }).context = { ...context, newCDPSession };
    const chatA = platform.window.createPanel({ kind: 'chat', title: 'A', localResourceRoots: [] });
    const chatB = platform.window.createPanel({ kind: 'chat', title: 'B', localResourceRoots: [] });
    const a = service.chatScope(chatA);
    const b = service.chatScope(chatB);
    const register = (page: object, scopeId?: string): Promise<unknown> =>
      (service as unknown as { registerPage: (p: unknown, owner?: string) => Promise<unknown> }).registerPage(page, scopeId);
    return { service, platform, routeCalls, unrouteCalls, chatA, chatB, a, b, register };
  }

  it('applies chat A\'s rule to A\'s page only, never to B\'s page or a request no page made', async () => {
    const { routeCalls, a, b, register } = twoChats();
    const pageA = fakePage();
    const pageB = fakePage();
    await register(pageA, a.id);
    await register(pageB, b.id);
    a.addInterceptRule({ pattern: '**/api/data', action: 'fulfill', fulfill: { status: 200, body: 'stub' } });
    const handler = routeCalls[0]!.handler;

    const fromA = fakeRoute({}, pageA);
    await handler(fromA.route);
    expect(fromA.calls.fulfill).toEqual([{ status: 200, body: 'stub' }]);
    expect(terminalCount(fromA.calls)).toBe(1);

    const fromB = fakeRoute({}, pageB);
    await handler(fromB.route);
    expect(fromB.calls.fallback).toBe(1);
    expect(terminalCount(fromB.calls)).toBe(1);

    // an unregistered page, a service worker's request and one made before its frame exists all pass on
    const fromUnknown = fakeRoute({}, fakePage());
    await handler(fromUnknown.route);
    expect(fromUnknown.calls.fallback).toBe(1);
    for (const message of ['Service Worker requests do not have an associated frame.', 'Frame for this navigation request is not available']) {
      const calls = { fallback: 0, fulfill: 0 };
      await handler({
        fallback: async () => { calls.fallback++; },
        fulfill: async () => { calls.fulfill++; },
        request: () => ({ frame: () => { throw new Error(message); } }),
      });
      expect(calls).toEqual({ fallback: 1, fulfill: 0 });
    }
  });

  it('applies a subagent\'s rule to every page of its chat, and lists it there only', async () => {
    const { service, routeCalls, chatA, a, b, register } = twoChats();
    const pageA = fakePage();
    await register(pageA, a.id);
    const sub = service.createAgentScope('sub-a', chatA);
    sub.addInterceptRule({ pattern: '**/tracker.png', action: 'block' });

    const fromA = fakeRoute({}, pageA);
    await routeCalls[0]!.handler(fromA.route);
    expect(fromA.calls.abort).toBe(1);
    expect(a.listInterceptRules().map((r) => r.pattern)).toEqual(['**/tracker.png']);
    expect(sub.listInterceptRules()).toHaveLength(1);
    expect(b.listInterceptRules()).toEqual([]);
  });

  it('passes on a request of a page still registering without waiting for it, and applies its chat\'s rule once it registered', async () => {
    let attach!: (s: unknown) => void;
    const { routeCalls, a, register } = twoChats(() => new Promise((resolve) => { attach = resolve; }));
    a.addInterceptRule({ pattern: '**/api/data', action: 'fulfill', fulfill: { status: 204 } });
    const popup = fakePage();
    const registered = register(popup, a.id);
    const first = fakeRoute({}, popup);
    await routeCalls[0]!.handler(first.route);
    expect(first.calls.fallback).toBe(1);
    expect(terminalCount(first.calls)).toBe(1);

    attach(session);
    await registered;
    const later = fakeRoute({}, popup);
    await routeCalls[0]!.handler(later.route);
    expect(later.calls.fulfill).toEqual([{ status: 204 }]);
  });

  it('a popup opened while its opener still registers takes the opener\'s chat', async () => {
    let attachOpener!: () => void;
    const openerAttached = new Promise<void>((resolve) => { attachOpener = resolve; });
    const opener = fakePage();
    const popupClosed = vi.fn(async () => {});
    const popup = { ...fakePage(), opener: async () => opener, close: popupClosed };
    const { a, register } = twoChats((page) => (page === opener ? openerAttached.then(() => session) : Promise.resolve(session)));
    const openerRegistered = register(opener, a.id);
    const popupRegistered = register(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    attachOpener();
    const [, entry] = (await Promise.all([openerRegistered, popupRegistered])) as [unknown, { ownerScopeId: string; openerPage?: unknown } | null];
    expect(popupClosed).not.toHaveBeenCalled();
    expect(entry?.ownerScopeId).toBe(a.id);
    expect(entry?.openerPage).toBe(opener);
  });

  it('a popup that closes while it waits for its opener is never registered', async () => {
    let attachOpener!: () => void;
    const openerAttached = new Promise<void>((resolve) => { attachOpener = resolve; });
    const opener = fakePage();
    let closed = false;
    const popup = { ...fakePage(), opener: async () => opener, isClosed: () => closed };
    const { service, a, register } = twoChats((page) => (page === opener ? openerAttached.then(() => session) : Promise.resolve(session)));
    const openerRegistered = register(opener, a.id);
    const popupRegistered = register(popup);
    await new Promise((resolve) => setTimeout(resolve, 0));

    closed = true;
    attachOpener();
    const [, entry] = await Promise.all([openerRegistered, popupRegistered]);
    expect(entry).toBeNull();
    expect((service as unknown as { pages: Map<unknown, unknown> }).pages.has(popup)).toBe(false);
  });

  it('lists and clears only the calling chat\'s rules', () => {
    const { routeCalls, unrouteCalls, a, b } = twoChats();
    a.addInterceptRule({ pattern: '**/a1.png', action: 'block' });
    a.addInterceptRule({ pattern: '**/a2.png', action: 'block' });
    b.addInterceptRule({ pattern: '**/b.png', action: 'block' });
    expect(a.listInterceptRules().map((r) => r.pattern)).toEqual(['**/a1.png', '**/a2.png']);
    expect(b.listInterceptRules().map((r) => r.pattern)).toEqual(['**/b.png']);

    b.clearInterceptRules();
    expect(unrouteCalls.map((c) => c.handler)).toEqual([routeCalls[2]!.handler]);
    expect(b.listInterceptRules()).toEqual([]);
    expect(a.listInterceptRules()).toHaveLength(2);
  });

  it('unroutes a chat\'s rules when the chat closes, its subagents\' included', () => {
    const { service, routeCalls, unrouteCalls, chatA, a, b } = twoChats();
    a.addInterceptRule({ pattern: '**/a.png', action: 'block' });
    service.createAgentScope('sub-a', chatA).addInterceptRule({ pattern: '**/sub.png', action: 'block' });
    b.addInterceptRule({ pattern: '**/b.png', action: 'block' });

    chatA.close();
    expect(unrouteCalls.map((c) => c.handler)).toEqual([routeCalls[0]!.handler, routeCalls[1]!.handler]);
    expect(b.listInterceptRules().map((r) => r.pattern)).toEqual(['**/b.png']);
    expect(() => a.addInterceptRule({ pattern: '**/late.png', action: 'block' })).toThrow(/disposed/);
  });

  it('ends the rules of a chat whose only scope is an agent\'s, as a remote chat\'s view proxy can be', () => {
    const { service, platform, routeCalls, unrouteCalls } = twoChats();
    const proxy = platform.window.createPanel({ kind: 'chat', title: 'remote view', localResourceRoots: [] });
    service.createAgentScope('view-1/agent-7', proxy).addInterceptRule({ pattern: '**/remote.png', action: 'block' });

    proxy.close();
    expect(unrouteCalls.map((c) => c.handler)).toEqual([routeCalls[0]!.handler]);
  });

  it('refuses a rule from a scope that has no chat', () => {
    const { service } = twoChats();
    expect(() => service.createAgentScope('no-chat').addInterceptRule({ pattern: '**/x.png', action: 'block' })).toThrow(/belongs to no chat/);
  });

  it('registers no scope for a chat that already closed, so a late agent scope of it adds no rule', () => {
    const { service, routeCalls, chatA } = twoChats();
    chatA.close();
    const late = service.createAgentScope('late-agent', chatA);
    expect(() => late.addInterceptRule({ pattern: '**/late.png', action: 'block' })).toThrow(/disposed/);
    expect(routeCalls).toEqual([]);
    expect(late.listInterceptRules()).toEqual([]);
  });

  describe("a served grant host the rule's chat does not hold", () => {
    const GRANT_A = `http://${'a'.repeat(32)}.localhost:5000`;
    const GRANT_B = `http://${'b'.repeat(32)}.localhost:5001`;
    const servedPages = (owned: string) => ({ toFile: (url: string) => url, restoreTarget: async () => ({ refused: 'not here' }), ownsOrigin: (origin: string) => origin === owned });

    it("aborts the request so no rule answers it, and applies the rule on the chat's own grant host and any other address as before", async () => {
      const { service, routeCalls, chatA, chatB, a, b, register } = twoChats();
      service.bindServedPages(chatA, servedPages(GRANT_A));
      service.bindServedPages(chatB, servedPages(GRANT_B));
      const pageA = fakePage();
      const pageB = fakePage();
      await register(pageA, a.id);
      await register(pageB, b.id);
      b.addInterceptRule({ pattern: '**/p.html', action: 'fulfill', fulfill: { status: 200, body: 'stub' } });
      b.addInterceptRule({ pattern: '**/app.js', action: 'continue', modify: { headers: { 'x-b': '1' } } });
      const [fulfill, modify] = routeCalls.map((call) => call.handler);

      // B's page, an out-of-process frame of it included, asking for A's served page
      for (const [handler, url] of [[fulfill!, `${GRANT_A}/p.html`], [modify!, `${GRANT_A}/app.js`]] as const) {
        const toA = fakeRoute({}, pageB, url);
        await handler(toA.route);
        expect(toA.calls.abortCodes, url).toEqual(['blockedbyclient']);
        expect(terminalCount(toA.calls)).toBe(1);
      }

      const ownGrant = fakeRoute({}, pageB, `${GRANT_B}/p.html`);
      await fulfill!(ownGrant.route);
      expect(ownGrant.calls.fulfill).toEqual([{ status: 200, body: 'stub' }]);
      const ownModified = fakeRoute({ 'x-existing': '1' }, pageB, `${GRANT_B}/app.js`);
      await modify!(ownModified.route);
      expect(ownModified.calls.continue).toEqual([{ headers: { 'x-existing': '1', 'x-b': '1' } }]);
      const elsewhere = fakeRoute({}, pageB, 'https://site.example/p.html');
      await fulfill!(elsewhere.route);
      expect(elsewhere.calls.fulfill).toEqual([{ status: 200, body: 'stub' }]);

      // A's own request to its grant host passes B's rule untouched, to A's guard and the network
      const fromA = fakeRoute({}, pageA, `${GRANT_A}/p.html`);
      await fulfill!(fromA.route);
      expect(fromA.calls.fallback).toBe(1);
      expect(terminalCount(fromA.calls)).toBe(1);
    });

    it('holds no grant host for a chat whose served pages are not bound', async () => {
      const { service, routeCalls, chatB, b, register } = twoChats();
      const pageB = fakePage();
      await register(pageB, b.id);
      const binding = service.bindServedPages(chatB, servedPages(GRANT_B));
      b.addInterceptRule({ pattern: '**/p.html', action: 'fulfill', fulfill: { status: 200, body: 'stub' } });
      binding.dispose();
      const own = fakeRoute({}, pageB, `${GRANT_B}/p.html`);
      await routeCalls[0]!.handler(own.route);
      expect(own.calls.abortCodes).toEqual(['blockedbyclient']);
    });
  });
});

/**
 * Slice 5 / S6 — the DevTools debugging port.
 *
 * Two independent behaviours, both driven through the REAL `openDevToolsFor` / `readDevToolsPort`:
 *  1. STALENESS. `DevToolsActivePort` survives a crashed launch, so the port it names can now belong
 *     to an unrelated local process. Opening an external window at that port would aim the user (and
 *     a DevTools client) at a foreign service. A real loopback HTTP server stands in for that process,
 *     so the probe is exercised end-to-end rather than against a mocked fetch.
 *  2. DISABLED. With `damocles.browser.devToolsPort` false there is no port at all, so the button must
 *     explain why and offer Open Settings — and must not probe anything.
 */
describe('Slice 5 — DevTools port: staleness guard + disabled path (S6)', () => {
  let server: Server | null = null;
  let userDataDir = '';
  let warningChoice: string | undefined;

  // The staleness guard only runs with the port enabled, so each test starts with the setting on.
  let platform: FakePlatform;

  /** Serve `payload` on loopback; `null` yields a real port with NOTHING listening (connection refused). */
  async function serveOnPort(payload: string | null, contentType = 'application/json'): Promise<number> {
    if (payload === null) {
      const probe = createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      const dead = (probe.address() as AddressInfo).port;
      await new Promise<void>((r) => probe.close(() => r()));
      return dead;
    }
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': contentType });
      res.end(payload);
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return (server!.address() as AddressInfo).port;
  }

  async function serviceForPort(port: number): Promise<{ service: BrowserService; readPort: () => Promise<number | null> }> {
    await fsp.writeFile(join(userDataDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/abc\n`, 'utf8');
    const service = new BrowserService(platform);
    (service as unknown as { userDataDir: string }).userDataDir = userDataDir;
    return {
      service,
      readPort: () => (service as unknown as { readDevToolsPort: () => Promise<number | null> }).readDevToolsPort(),
    };
  }

  const openedExternal = (): readonly string[] => platform.shell.openedExternal;
  const openDevTools = (service: BrowserService): Promise<void> =>
    (service as unknown as { openDevToolsFor: (e: unknown) => Promise<void> })
      .openDevToolsFor({ page: { url: () => 'http://example.com' } });

  beforeEach(async () => {
    platform = createFakePlatform({ settings: { user: { 'damocles.browser.devToolsPort': true } } });
    userDataDir = await fsp.mkdtemp(join(tmpdir(), 'damocles-devtools-'));
    warningChoice = undefined;
    platform.notifications.answerWith(() => warningChoice);
  });

  afterEach(async () => {
    if (server) { await new Promise<void>((r) => server!.close(() => r())); server = null; }
    await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  });

  it('POSITIVE CONTROL — a Chrome-shaped /json/version payload yields the port', async () => {
    // Without this, every "returns null" assertion below would also pass against an implementation
    // that simply always returned null — i.e. a permanently broken DevTools button.
    const port = await serveOnPort(JSON.stringify({ Browser: 'Chrome/121.0.6167.85', 'Protocol-Version': '1.3' }));
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBe(port);
  });

  it('POSITIVE CONTROL — a headless Chrome payload is also accepted', async () => {
    const port = await serveOnPort(JSON.stringify({ Browser: 'HeadlessChrome/121.0.6167.85' }));
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBe(port);
  });

  it('returns null when the recorded port answers with a NON-Chrome payload (foreign process)', async () => {
    // The exact stale-file threat: another local service now owns the port and answers happily.
    const port = await serveOnPort(JSON.stringify({ Browser: 'nginx/1.25.3', status: 'ok' }));
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBeNull();
  });

  it('returns null when the port answers with a Firefox-shaped payload (not our browser)', async () => {
    const port = await serveOnPort(JSON.stringify({ Browser: 'Firefox/122.0' }));
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBeNull();
  });

  it('returns null when the port serves non-JSON (an unrelated HTTP service)', async () => {
    const port = await serveOnPort('<html><body>some other app</body></html>', 'text/html');
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBeNull();
  });

  it('returns null when the port refuses the connection (process gone)', async () => {
    const port = await serveOnPort(null);
    const { readPort } = await serviceForPort(port);
    expect(await readPort()).toBeNull();
  });

  it('returns null when DevToolsActivePort is absent or unparseable', async () => {
    const service = new BrowserService(createFakePlatform());
    (service as unknown as { userDataDir: string }).userDataDir = userDataDir;
    const readPort = () => (service as unknown as { readDevToolsPort: () => Promise<number | null> }).readDevToolsPort();
    expect(await readPort()).toBeNull(); // no file at all

    await fsp.writeFile(join(userDataDir, 'DevToolsActivePort'), 'not-a-port\n', 'utf8');
    expect(await readPort()).toBeNull();
  });

  it('a stale port never reaches openExternal — no window is opened at a foreign process', async () => {
    const port = await serveOnPort(JSON.stringify({ Browser: 'nginx/1.25.3' }));
    const { service } = await serviceForPort(port);

    await openDevTools(service);

    expect(openedExternal()).toHaveLength(0);
  });

  it('POSITIVE CONTROL — a LIVE Chrome-shaped endpoint does open the DevTools URL at that port', async () => {
    // Proves the previous test discriminates on the payload, not on openDevToolsFor being inert.
    // One server answers both /json/version (the staleness guard) and /json (the target list).
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/json/version'
        ? JSON.stringify({ Browser: 'Chrome/121.0.6167.85' })
        : JSON.stringify([{ id: 'TARGET1', type: 'page', url: 'http://example.com' }]));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const { service } = await serviceForPort(port);

    await openDevTools(service);

    const opened = openedExternal();
    expect(opened).toHaveLength(1);
    const url = opened[0]!;
    expect(url).toContain(`127.0.0.1:${port}`);
    expect(url).toContain('TARGET1');
  });

  describe('when damocles.browser.devToolsPort is disabled', () => {
    function disableSetting(): void {
      void platform.settings.update('damocles.browser.devToolsPort', false, 'user');
    }

    it('warns with an Open Settings action and never probes the port', async () => {
      // The port here is LIVE and Chrome-shaped, so an implementation that probed anyway would open a
      // window. That is what makes "never probes" a real assertion rather than a vacuous one.
      const port = await serveOnPort(JSON.stringify({ Browser: 'Chrome/121.0.6167.85' }));
      const { service } = await serviceForPort(port);
      disableSetting();

      await openDevTools(service);

      expect(platform.notifications.calls).toHaveLength(1);
      const { level, message, actions } = platform.notifications.calls[0]!;
      expect(level).toBe('warn');
      // The message names the setting and states that a RELAUNCH is required — a launch-time flag
      // cannot be toggled live, and implying otherwise would be a lie.
      expect(message).toContain('damocles.browser.devToolsPort');
      expect(message).toMatch(/relaunch/i);
      expect(actions).toContain('Open Settings');
      expect(openedExternal()).toHaveLength(0);
      expect(platform.editor.settingsQueries).toHaveLength(0);
    });

    it('opens the host settings at damocles.browser.devToolsPort when the user picks Open Settings', async () => {
      const port = await serveOnPort(JSON.stringify({ Browser: 'Chrome/121.0.6167.85' }));
      const { service } = await serviceForPort(port);
      disableSetting();
      warningChoice = 'Open Settings';

      await openDevTools(service);

      expect(platform.editor.settingsQueries).toEqual(['damocles.browser.devToolsPort']);
    });

    it('does NOT run the command when the user dismisses the warning', async () => {
      const port = await serveOnPort(JSON.stringify({ Browser: 'Chrome/121.0.6167.85' }));
      const { service } = await serviceForPort(port);
      disableSetting();
      warningChoice = undefined; // dismissed

      await openDevTools(service);

      expect(platform.notifications.calls).toHaveLength(1);
      expect(platform.editor.settingsQueries).toHaveLength(0);
    });

    it('POSITIVE CONTROL — with the setting ENABLED the same call probes and opens, no warning', async () => {
      // Pins that the warning path is gated on the setting rather than always taken.
      server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(req.url === '/json/version'
          ? JSON.stringify({ Browser: 'Chrome/121.0.6167.85' })
          : JSON.stringify([{ id: 'TARGET2', type: 'page', url: 'http://example.com' }]));
      });
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      const { service } = await serviceForPort(port);

      await openDevTools(service);

      expect(platform.notifications.calls).toHaveLength(0);
      expect(openedExternal()).toHaveLength(1);
    });
  });

  it('the setting reader defaults to FALSE, so the unauthenticated port is opt in', () => {
    // The fake store returns the CALLER's default for an unset key, so this asserts production passes
    // `false` as the default to `get('damocles.browser.devToolsPort', ...)`.
    const service = new BrowserService(createFakePlatform());
    expect((service as unknown as { readDevToolsPortSetting: () => boolean }).readDevToolsPortSetting()).toBe(false);
  });

  it('the setting reader falls back to FALSE when the configuration lookup throws', () => {
    const throwing = { ...createFakePlatform().settings, get: () => { throw new Error('workspace not ready'); } } as SettingsStore;
    const service = new BrowserService({ ...createFakePlatform(), settings: throwing });
    expect((service as unknown as { readDevToolsPortSetting: () => boolean }).readDevToolsPortSetting()).toBe(false);
  });
});
