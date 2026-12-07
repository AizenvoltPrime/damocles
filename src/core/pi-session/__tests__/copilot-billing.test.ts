import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { ACCOUNT_BILLING_CHECKS, accountBillingOf, copilotBilledByTokens } from '../copilot-billing';
import type { CopilotBillingDeps } from '../copilot-billing-deps';
import { BILLING_BY_ACCOUNT_PROVIDERS } from '../provider-defs';
import { installLogSink } from '../../logger';
import type { LogSink } from '../../../platform/log-sink';

interface Answer {
  readonly status: number;
  readonly body?: unknown;
  readonly chunked?: true;
}

/** GitHub's `copilot_internal/user`, served locally; each test's account answers with its own body or status. */
describe('copilotBilledByTokens', () => {
  const asked: Array<{ url: string; authorization: string | undefined }> = [];
  const answers = new Map<string, Answer>();
  const dirs: string[] = [];
  let server: http.Server;
  let origin: string;
  let tokens = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const answer = answers.get(String(req.headers.authorization)) ?? { status: 404 };
      const text = answer.body === undefined ? '' : JSON.stringify(answer.body);
      if (!answer.chunked) {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(text);
        return;
      }
      // no content-length, so only the read itself can bound the body
      res.writeHead(answer.status, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
      for (let i = 0; i < text.length; i += 8192) res.write(text.slice(i, i + 8192));
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    asked.length = 0;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Every request goes to the local server; the URL and credential it was meant for are recorded. */
  const deps = (now = () => 0): CopilotBillingDeps => ({
    now,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      asked.push({ url: String(input), authorization: headers.get('authorization') ?? undefined });
      return fetch(`${origin}${new URL(String(input)).pathname}`, init);
    },
  });

  /** An agent folder whose github-copilot sign-in holds a fresh GitHub token that `answer` serves. */
  const signedIn = (answer: Answer, extra: Record<string, unknown> = {}): { agentDir: string; token: string } => {
    const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-copilot-billing-')));
    dirs.push(agentDir);
    const token = `gho_test_${++tokens}`;
    fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: token, access: 'copilot-access', expires: Date.now() + 3_600_000, ...extra } }));
    answers.set(`Bearer ${token}`, answer);
    return { agentDir, token };
  };

  it('is true only when GitHub reports token_based_billing true, asking api.github.com with the stored GitHub token', async () => {
    const yes = signedIn({ status: 200, body: { token_based_billing: true } });
    expect(await copilotBilledByTokens(yes.agentDir, deps())).toBe(true);
    expect(asked).toEqual([{ url: 'https://api.github.com/copilot_internal/user', authorization: `Bearer ${yes.token}` }]);
    expect(await copilotBilledByTokens(signedIn({ status: 200, body: { token_based_billing: false } }).agentDir, deps())).toBe(false);
    expect(await copilotBilledByTokens(signedIn({ status: 200, body: { login: 'octocat' } }).agentDir, deps())).toBe(false);
  });

  it('asks an enterprise sign-in\'s own GitHub host, normalized as pi normalizes it', async () => {
    const enterprise = signedIn({ status: 200, body: { token_based_billing: true } }, { enterpriseUrl: 'ghe.example.com' });
    expect(await copilotBilledByTokens(enterprise.agentDir, deps())).toBe(true);
    const spelled = signedIn({ status: 200, body: { token_based_billing: true } }, { enterpriseUrl: ' https://ghe.example.com:8443/path ' });
    expect(await copilotBilledByTokens(spelled.agentDir, deps())).toBe(true);
    expect(asked.map((a) => a.url)).toEqual(['https://api.ghe.example.com/copilot_internal/user', 'https://api.ghe.example.com/copilot_internal/user']);
  });

  // A JSON.parse message quotes the file's text, which holds the stored GitHub token.
  it('logs no text of an unparsable auth file', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line: string) => lines.push(line), show: () => {} } as unknown as LogSink);
    try {
      const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-copilot-billing-')));
      dirs.push(agentDir);
      fs.writeFileSync(path.join(agentDir, 'auth.json'), '{"github-copilot":{"refresh":"gho_SECRET');
      expect(await copilotBilledByTokens(agentDir, deps())).toBe(false);
      expect(asked).toEqual([]);
      expect(lines.some((line) => line.includes('auth.json unreadable'))).toBe(true);
      expect(lines.join('\n')).not.toContain('gho_SECRET');
    } finally {
      installLogSink(undefined as unknown as LogSink);
    }
  });

  it('is false, logged, when the auth file cannot be read, asking nothing', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line: string) => lines.push(line), show: () => {} } as unknown as LogSink);
    try {
      const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-copilot-billing-')));
      dirs.push(agentDir);
      // a folder where the file belongs fails the read with EISDIR, not ENOENT
      fs.mkdirSync(path.join(agentDir, 'auth.json'));
      expect(await copilotBilledByTokens(agentDir, deps())).toBe(false);
      expect(asked).toEqual([]);
      expect(lines.filter((line) => line.includes('[CopilotBilling]'))).toHaveLength(1);
    } finally {
      installLogSink(undefined as unknown as LogSink);
    }
  });

  it('is false for a failed request, logged once, however many decisions ask', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line: string) => lines.push(line), show: () => {} } as unknown as LogSink);
    try {
      const failing = signedIn({ status: 500, body: { message: 'boom' } });
      const verdicts = await Promise.all(Array.from({ length: 20 }, () => copilotBilledByTokens(failing.agentDir, deps())));
      expect(verdicts.every((v) => v === false)).toBe(true);
      expect(asked).toHaveLength(1);
      expect(lines.filter((line) => line.includes('[CopilotBilling]'))).toHaveLength(1);
      expect(lines.join('\n')).not.toContain(failing.token);
    } finally {
      installLogSink(undefined as unknown as LogSink);
    }
  });

  it('asks once per account until the answer is an hour old', async () => {
    let now = 0;
    const account = signedIn({ status: 200, body: { token_based_billing: true } });
    for (let i = 0; i < 5; i++) await copilotBilledByTokens(account.agentDir, deps(() => now));
    expect(asked).toHaveLength(1);
    now = 60 * 60 * 1000;
    await copilotBilledByTokens(account.agentDir, deps(() => now));
    expect(asked).toHaveLength(2);
  });

  it('asks again a minute after a failed ask, not an hour', async () => {
    let now = 0;
    const account = signedIn({ status: 503, body: { message: 'unavailable' } });
    expect(await copilotBilledByTokens(account.agentDir, deps(() => now))).toBe(false);
    now = 59_999;
    await copilotBilledByTokens(account.agentDir, deps(() => now));
    expect(asked).toHaveLength(1);
    answers.set(`Bearer ${account.token}`, { status: 200, body: { token_based_billing: true } });
    now = 60_000;
    expect(await copilotBilledByTokens(account.agentDir, deps(() => now))).toBe(true);
    expect(asked).toHaveLength(2);
  });

  // fetch's header check quotes a value it refuses, which here is `Bearer <token>`.
  it('asks nothing for a stored token no header may carry, and logs no part of it', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line: string) => lines.push(line), show: () => {} } as unknown as LogSink);
    try {
      const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-copilot-billing-')));
      dirs.push(agentDir);
      fs.writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'gho_SECRET\nX-Injected: 1', access: 'a', expires: Date.now() + 3_600_000 } }));
      expect(await copilotBilledByTokens(agentDir, deps())).toBe(false);
      expect(asked).toEqual([]);
      expect(lines.join('\n')).not.toContain('gho_SECRET');
    } finally {
      installLogSink(undefined as unknown as LogSink);
    }
  });

  it('reads no more than 64 KiB of an answer, declared or streamed', async () => {
    const padded = { token_based_billing: true, padding: 'x'.repeat(70 * 1024) };
    expect(await copilotBilledByTokens(signedIn({ status: 200, body: padded }).agentDir, deps())).toBe(false);
    expect(await copilotBilledByTokens(signedIn({ status: 200, body: padded, chunked: true }).agentDir, deps())).toBe(false);
    expect(await copilotBilledByTokens(signedIn({ status: 200, body: { token_based_billing: true }, chunked: true }).agentDir, deps())).toBe(true);
  });

  it('releases the body of an HTTP error unread', async () => {
    const account = signedIn({ status: 200 });
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => { cancelled = true; } });
    expect(await copilotBilledByTokens(account.agentDir, { now: () => 0, fetch: async () => new Response(body, { status: 500 }) })).toBe(false);
    expect(cancelled).toBe(true);
  });

  it('has an account check for every provider billed by account', () => {
    expect(BILLING_BY_ACCOUNT_PROVIDERS.length).toBeGreaterThan(0);
    for (const provider of BILLING_BY_ACCOUNT_PROVIDERS) expect(ACCOUNT_BILLING_CHECKS.has(provider)).toBe(true);
  });

  it('is false with no stored GitHub token, asking nothing, and for any provider but github-copilot', async () => {
    const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-copilot-billing-')));
    dirs.push(agentDir);
    expect(await copilotBilledByTokens(agentDir, deps())).toBe(false);
    const yes = signedIn({ status: 200, body: { token_based_billing: true } });
    expect(await accountBillingOf(yes.agentDir, deps())('openrouter')).toBe(false);
    expect(asked).toEqual([]);
  });
});
