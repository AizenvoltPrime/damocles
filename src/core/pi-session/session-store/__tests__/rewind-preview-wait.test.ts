import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { getPiCodingAgent, initPiLoader } from '../../pi-loader';
import { ensurePiSessionDir } from '../session-dir';
import { getPiRewindHistory } from '../rewind';
import { AutoCheckpointProducer, folderIdFor, getFolderRepoDir, withRepoLock } from '../../checkpoints';

// The history's wait for the folder lock, short here so a test outlasts it.
const bound = vi.hoisted(() => ({ ms: 30_000 }));
vi.mock('../../checkpoint-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../checkpoint-service')>();
  return {
    ...actual,
    get RESTORE_WAIT_MS() {
      return bound.ms;
    },
  };
});

const CAP = 25 * 1024 * 1024;
let root: string;
let cwd: string;

function write(rel: string, content: string): void {
  const full = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rw-wait-'));
  cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(async () => {
  bound.ms = 30_000;
  await fs.promises.rm(getFolderRepoDir(folderIdFor(cwd)), { recursive: true, force: true });
  await fs.promises.rm(root, { recursive: true, force: true });
});

/** A session with one recorded turn that changed notes.txt, and a file made after it that only a live diff lists. */
async function sessionWithOneTurn(): Promise<{ sm: SessionManager; userId: string }> {
  await initPiLoader();
  const pi = getPiCodingAgent();
  if (!pi) throw new Error('pi coding-agent failed to load');
  const sm: SessionManager = pi.SessionManager.create(cwd, ensurePiSessionDir(cwd));
  type Message = Parameters<SessionManager['appendMessage']>[0];
  const userId = sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'turn' }], timestamp: Date.now() } as Message);
  write('notes.txt', 'v1\n');
  const p = new AutoCheckpointProducer({ sessionId: sm.getSessionId(), sessionFile: sm.getSessionFile()!, cwd, maxFileSizeBytes: () => CAP, createTurnId: () => 'turn', now: () => new Date() });
  const started = await p.turnStart({ userEntryId: userId, prompt: 'turn' });
  if (!started.ok) throw new Error(started.message);
  write('notes.txt', 'v2\n');
  const finalized = await p.finalizeRun();
  if (!finalized.ok) throw new Error('no record');
  sm.appendCustomEntry('damocles-checkpoint', finalized.record);
  write('later.txt', 'made after the turn\n');
  return { sm, userId };
}

describe('the rewind history while another holder keeps the folder lock', { timeout: 120_000 }, () => {
  it('gives up the live diff as soon as the panel that asked goes away', async () => {
    const { sm, userId } = await sessionWithOneTurn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const lock = withRepoLock(getFolderRepoDir(folderIdFor(cwd)), async () => {
      entered();
      await held;
    });
    await holding;
    const panel = new AbortController();
    try {
      const asked = getPiRewindHistory(cwd, sm.getSessionId(), CAP, undefined, cwd, panel.signal);
      setTimeout(() => panel.abort(), 200);
      const history = await Promise.race([asked, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the history outlived its panel')), 10_000))]);
      expect(history.items.find((item) => item.messageId === userId)?.files?.map((file) => file.displayName)).toEqual(['notes.txt']);
    } finally {
      release();
      await lock;
    }
  });

  it('gives up the live diff once its wait is over and shows each turn\'s own changes', async () => {
    await initPiLoader();
    const pi = getPiCodingAgent();
    if (!pi) throw new Error('pi coding-agent failed to load');
    const sm: SessionManager = pi.SessionManager.create(cwd, ensurePiSessionDir(cwd));
    type Message = Parameters<SessionManager['appendMessage']>[0];
    const userId = sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'turn' }], timestamp: Date.now() } as Message);
    write('notes.txt', 'v1\n');
    const p = new AutoCheckpointProducer({ sessionId: sm.getSessionId(), sessionFile: sm.getSessionFile()!, cwd, maxFileSizeBytes: () => CAP, createTurnId: () => 'turn', now: () => new Date() });
    const started = await p.turnStart({ userEntryId: userId, prompt: 'turn' });
    if (!started.ok) throw new Error(started.message);
    write('notes.txt', 'v2\n');
    const finalized = await p.finalizeRun();
    if (!finalized.ok) throw new Error('no record');
    sm.appendCustomEntry('damocles-checkpoint', finalized.record);
    // the live diff would list this file too, the turn's own changes do not
    write('later.txt', 'made after the turn\n');

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => (entered = resolve));
    const lock = withRepoLock(getFolderRepoDir(folderIdFor(cwd)), async () => {
      entered();
      await held;
    });
    await holding;
    bound.ms = 300;
    let settledWhileHeld = false;
    try {
      const history = await Promise.race([getPiRewindHistory(cwd, sm.getSessionId(), CAP), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the history waited past its bound')), 20_000))]);
      settledWhileHeld = true;
      expect(history.items.find((item) => item.messageId === userId)?.files?.map((file) => file.displayName)).toEqual(['notes.txt']);
    } finally {
      release();
      await lock;
    }
    expect(settledWhileHeld).toBe(true);
    bound.ms = 30_000;
    const live = await getPiRewindHistory(cwd, sm.getSessionId(), CAP);
    expect(live.items.find((item) => item.messageId === userId)?.files?.map((file) => file.displayName).sort()).toEqual(['later.txt', 'notes.txt']);
  });
});
