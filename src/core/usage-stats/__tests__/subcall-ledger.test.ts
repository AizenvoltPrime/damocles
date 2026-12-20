import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../../logger', () => ({ log: vi.fn() }));

import { recordSubCallSpend } from '../subcall-ledger';

const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } };
const message = { provider: 'openai', model: 'gpt-6-luna', stopReason: 'stop' as const, usage };

describe('recordSubCallSpend', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subcall-ledger-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('creates the directory and appends one JSON line per call', () => {
    const ledger = path.join(dir, 'nested', 'subcalls.jsonl');
    recordSubCallSpend(message, 'btw', { cwd: '/ws', sessionId: 's', chargeBudget: () => undefined }, ledger);
    recordSubCallSpend(message, 'session-title', {}, ledger);
    const lines = fs.readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ v: 1, type: 'subcall', purpose: 'btw', provider: 'openai', model: 'gpt-6-luna', stopReason: 'stop', cwd: '/ws', sessionId: 's', usage });
    expect(lines[1]).toMatchObject({ purpose: 'session-title', cwd: null, sessionId: null });
    expect(lines[0]!['id']).not.toBe(lines[1]!['id']);
    expect(Number.isNaN(Date.parse(String(lines[0]!['timestamp'])))).toBe(false);
  });

  it("records a page's model call under its own purpose, attributed to the host chat", () => {
    const ledger = path.join(dir, 'subcalls.jsonl');
    recordSubCallSpend(message, 'artifact-model', { cwd: '/ws', sessionId: 'chat-1', chargeBudget: () => undefined }, ledger);
    expect(JSON.parse(fs.readFileSync(ledger, 'utf8'))).toMatchObject({ purpose: 'artifact-model', cwd: '/ws', sessionId: 'chat-1', usage });
  });

  it('writes nothing for a call that billed nothing, and trusts tokens over a zero totalTokens', () => {
    const ledger = path.join(dir, 'subcalls.jsonl');
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    recordSubCallSpend({ ...message, usage: zero }, 'btw', {}, ledger);
    expect(fs.existsSync(ledger)).toBe(false);
    recordSubCallSpend({ ...message, usage: { ...zero, input: 7 } }, 'btw', {}, ledger);
    recordSubCallSpend({ ...message, usage: { ...zero, cost: { ...zero.cost, total: 0.01 } } }, 'btw', {}, ledger);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it("charges a chat's budget the call's cost once, and nothing for a call with no chat or no usage", () => {
    const ledger = path.join(dir, 'subcalls.jsonl');
    const chargeBudget = vi.fn();
    recordSubCallSpend(message, 'design-parity', { cwd: '/ws', sessionId: 'chat-1', chargeBudget }, ledger);
    expect(chargeBudget).toHaveBeenCalledTimes(1);
    expect(chargeBudget).toHaveBeenCalledWith(0.5);
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    recordSubCallSpend({ ...message, usage: zero }, 'btw', { cwd: '/ws', sessionId: 'chat-1', chargeBudget }, ledger);
    recordSubCallSpend(message, 'memory-merge', {}, ledger);
    recordSubCallSpend(message, 'commit-message', { cwd: '/ws' }, ledger);
    expect(chargeBudget).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(ledger, 'utf8').trim().split('\n')).toHaveLength(3);
  });

  it("charges the chat's budget when the ledger cannot be written", () => {
    const ledger = path.join(dir, 'is-a-dir');
    fs.mkdirSync(ledger, { recursive: true });
    const chargeBudget = vi.fn();
    recordSubCallSpend(message, 'btw', { cwd: '/ws', sessionId: 'chat-1', chargeBudget }, ledger);
    expect(chargeBudget).toHaveBeenCalledWith(0.5);
  });

  it('does not throw when the ledger cannot be written', () => {
    const ledger = path.join(dir, 'is-a-dir');
    fs.mkdirSync(ledger, { recursive: true });
    expect(() => recordSubCallSpend(message, 'memory-merge', {}, ledger)).not.toThrow();
  });
});
