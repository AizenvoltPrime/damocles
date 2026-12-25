import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakePlatform } from '../../../__mocks__/fake-platform';
import { MAX_ARTIFACT_SEND_BYTES } from '../../../shared/artifact-page-api';
import { ARTIFACT_MODEL_TIMEOUT_MS, MAX_ARTIFACT_MODEL_REPLY_BYTES, MAX_ARTIFACT_MODEL_TOKENS } from '../../../shared/types/artifacts';
import { STEER_INSTRUCTION_PREFIX } from '../../../shared/steer';
import { installLogSink } from '../../logger';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { artifactFolderOf, INDEX_FILE } from '../artifact-paths';
import { SessionArtifacts } from '../session-artifacts';
import { cutUtf8, openPageFile, pageModelCall, pageSystemPrompt, sendToChat, type PageModelCall, type PageModelDeps, type PageSendDeps } from '../page-actions';

const BOARD = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.board';

describe('sendToChat', () => {
  function deps(target: Awaited<ReturnType<PageSendDeps['target']>>, queued = true) {
    const composer = vi.fn(async (_text: string) => undefined);
    const queue = vi.fn(async (_title: string, _text: string) => queued);
    return { target: async () => target, composer, queue };
  }

  it("queues the text of a page that was not imported as the chat's prompt, framed with its artifact and never steer-prefixed", async () => {
    const d = deps({ title: 'Release board', composerOnly: false });
    expect(await sendToChat(d, BOARD, 'Ship v2\nnow')).toBe('sent');
    expect(d.composer).not.toHaveBeenCalled();
    const [title, text] = d.queue.mock.calls[0]!;
    expect(title).toBe('Release board');
    expect(text).toBe(`From the artifact "Release board" (${path.join(artifactFolderOf(BOARD), INDEX_FILE)}):\nShip v2\nnow`);
    expect(text.startsWith(STEER_INSTRUCTION_PREFIX)).toBe(false);
  });

  it("puts an imported page's text in the composer under its first line and never queues a prompt", async () => {
    const d = deps({ title: 'Release board', composerOnly: true });
    expect(await sendToChat(d, BOARD, 'Ship v2')).toBe('composer');
    expect(d.composer).toHaveBeenCalledWith('From the artifact "Release board":\nShip v2');
    expect(d.queue).not.toHaveBeenCalled();
  });

  it('shows hidden characters of the text as escapes, keeping its lines', async () => {
    const d = deps({ title: 'Board', composerOnly: true });
    await sendToChat(d, BOARD, 'a\u202Eb\nc');
    expect(d.composer).toHaveBeenCalledWith('From the artifact "Board":\na\\u{202E}b\nc');
  });

  it('answers refused when no run may start, and throws for an artifact the chat may not open or text past the bound', async () => {
    expect(await sendToChat(deps({ title: 'Board', composerOnly: false }, false), BOARD, 'x')).toBe('refused');
    await expect(sendToChat(deps(undefined), BOARD, 'x')).rejects.toThrow('may not open');
    const d = deps({ title: 'Board', composerOnly: false });
    await expect(sendToChat(d, BOARD, 'é'.repeat(MAX_ARTIFACT_SEND_BYTES / 2 + 1))).rejects.toThrow('at most');
    expect(d.queue).not.toHaveBeenCalled();
  });
});

describe('openPageFile', () => {
  let root: string;
  let chat: string;
  let outside: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-page-open-')));
    chat = path.join(root, 'proj');
    outside = path.join(root, 'secret.txt');
    fs.mkdirSync(path.join(chat, 'src'), { recursive: true });
    fs.writeFileSync(path.join(chat, 'src', 'x.ts'), 'export {};\n');
    fs.writeFileSync(outside, 'no');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function deps(mayOpen = true) {
    const platform = createFakePlatform();
    const open = vi.fn(async (_file: string, _line: number) => undefined);
    return { mayOpen: async () => mayOpen, chatFolder: chat, mention: { folders: { resolve: () => undefined }, confinement: platform.confinement, trust: { isTrusted: () => false } }, open };
  }

  it("opens a file of the chat's folder at the line", async () => {
    const d = deps();
    expect(await openPageFile(d, BOARD, 'src/x.ts', 42)).toBe('opened');
    expect(d.open).toHaveBeenCalledWith(path.join(chat, 'src', 'x.ts'), 42);
  });

  it('refuses a path outside the folder, an absolute or network path, a folder and a missing file, opening nothing', async () => {
    const d = deps();
    for (const relPath of ['../secret.txt', 'src/../../secret.txt', outside, '//server/share/x.ts', '\\\\server\\share\\x.ts', 'C:/x.ts', 'src', 'src/missing.ts', './src/x.ts']) {
      expect(await openPageFile(d, BOARD, relPath, 1), relPath).toBe('refused');
    }
    expect(d.open).not.toHaveBeenCalled();
  });

  it('refuses a link leading out of the folder', async () => {
    try {
      fs.symlinkSync(outside, path.join(chat, 'src', 'leak.txt'), 'file');
    } catch {
      return; // creating a link needs a privilege Windows may not grant
    }
    const d = deps();
    expect(await openPageFile(d, BOARD, 'src/leak.txt', 1)).toBe('refused');
    expect(d.open).not.toHaveBeenCalled();
  });

  it('refuses a file that cannot be read, and logs that without the path the page named', async () => {
    const lines: string[] = [];
    installLogSink({ appendLine: (line) => void lines.push(line), show: () => undefined, dispose: () => undefined });
    const d = deps();
    const unreadable = { ...d, mention: { ...d.mention, confinement: { confineExisting: async () => ({ ok: false as const, reason: 'failed' as const }) } } };
    expect(await openPageFile(unreadable, BOARD, 'src/x.ts', 1)).toBe('refused');
    expect(lines).toEqual([expect.stringContaining(`a path artifact ${BOARD} named could not be resolved: unreadable`)]);
    expect(lines.join()).not.toContain('x.ts');
  });

  it('throws for an artifact the chat may not open and for a line out of range', async () => {
    await expect(openPageFile(deps(false), BOARD, 'src/x.ts', 1)).rejects.toThrow('may not open');
    await expect(openPageFile(deps(), BOARD, 'src/x.ts', 0)).rejects.toThrow('line');
  });
});

describe('pageModelCall', () => {
  afterEach(() => vi.useRealTimers());

  function deps(over: Partial<PageModelDeps> = {}) {
    const calls: PageModelCall[] = [];
    const base = {
      refused: vi.fn(() => false),
      granted: vi.fn(async () => false),
      ask: vi.fn(async (_signal: AbortSignal) => true),
      run: vi.fn(async (call: PageModelCall, _signal: AbortSignal): Promise<string | undefined> => {
        calls.push(call);
        return 'the reply';
      }),
    };
    return { ...base, ...over, calls };
  }
  const live = () => new AbortController().signal;

  it('asks without a grant, runs on Allow with maxTokens clamped, and replies whole', async () => {
    const d = deps();
    expect(await pageModelCall(d, BOARD, { prompt: 'Summarize', system: 'Be short', maxTokens: 100_000 }, live())).toEqual({ reply: 'the reply' });
    expect(d.ask).toHaveBeenCalledTimes(1);
    expect(d.calls).toEqual([{ prompt: 'Summarize', system: 'Be short', maxTokens: MAX_ARTIFACT_MODEL_TOKENS }]);
    await pageModelCall(d, BOARD, { prompt: 'x', maxTokens: 10 }, live());
    await pageModelCall(d, BOARD, { prompt: 'x' }, live());
    expect(d.calls.slice(1)).toEqual([{ prompt: 'x', maxTokens: 10 }, { prompt: 'x', maxTokens: MAX_ARTIFACT_MODEL_TOKENS }]);
  });

  it('runs without asking while meta.json grants it', async () => {
    const d = deps({ granted: vi.fn(async () => true) });
    expect(await pageModelCall(d, BOARD, { prompt: 'x' }, live())).toEqual({ reply: 'the reply' });
    expect(d.ask).not.toHaveBeenCalled();
  });

  it('is refused before it asks when no run may start (the budget, the model)', async () => {
    const d = deps({ refused: vi.fn(() => true) });
    expect(await pageModelCall(d, BOARD, { prompt: 'x' }, live())).toEqual({ refused: 'refused' });
    expect(d.ask).not.toHaveBeenCalled();
    expect(d.run).not.toHaveBeenCalled();
  });

  it('is refused after the answer when the chat changed while the user answered', async () => {
    const refused = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const d = deps({ refused });
    expect(await pageModelCall(d, BOARD, { prompt: 'x' }, live())).toEqual({ refused: 'refused' });
    expect(d.ask).toHaveBeenCalledTimes(1);
    expect(d.run).not.toHaveBeenCalled();
  });

  it('answers denied on Deny and runs nothing', async () => {
    const d = deps({ ask: vi.fn(async () => false) });
    expect(await pageModelCall(d, BOARD, { prompt: 'x' }, live())).toEqual({ refused: 'denied' });
    expect(d.run).not.toHaveBeenCalled();
  });

  it('answers failed when the model failed or the run threw', async () => {
    expect(await pageModelCall(deps({ run: vi.fn(async () => undefined) }), BOARD, { prompt: 'x' }, live())).toEqual({ refused: 'failed' });
    expect(await pageModelCall(deps({ run: vi.fn(async () => Promise.reject(new Error('provider said: secret'))) }), BOARD, { prompt: 'x' }, live())).toEqual({ refused: 'failed' });
  });

  it('cuts the reply at its byte bound, never inside a character', async () => {
    const long = `${'a'.repeat(MAX_ARTIFACT_MODEL_REPLY_BYTES - 1)}é and more`;
    const answer = await pageModelCall(deps({ run: vi.fn(async () => long) }), BOARD, { prompt: 'x' }, live());
    expect(answer).toEqual({ reply: 'a'.repeat(MAX_ARTIFACT_MODEL_REPLY_BYTES - 1) });
    expect(cutUtf8('ab', 5)).toBe('ab');
  });

  it('times the run out, never the wait for the user', async () => {
    vi.useFakeTimers();
    let allow!: (allowed: boolean) => void;
    let runSignal: AbortSignal | undefined;
    const d = deps({
      ask: vi.fn(() => new Promise<boolean>((resolve) => { allow = resolve; })),
      run: vi.fn((_call: PageModelCall, signal: AbortSignal) => new Promise<string | undefined>((resolve) => {
        runSignal = signal;
        signal.addEventListener('abort', () => resolve(undefined));
      })),
    });
    const answer = pageModelCall(d, BOARD, { prompt: 'x' }, live());
    await vi.advanceTimersByTimeAsync(ARTIFACT_MODEL_TIMEOUT_MS * 2);
    expect(d.run).not.toHaveBeenCalled();
    allow(true);
    await vi.advanceTimersByTimeAsync(ARTIFACT_MODEL_TIMEOUT_MS - 1);
    expect(runSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await answer).toEqual({ refused: 'timeout' });
  });

  it("rejects once the request's signal aborts, during the ask or the run, and the run sees the abort", async () => {
    const asking = new AbortController();
    const d1 = deps({
      ask: vi.fn((signal: AbortSignal) => new Promise<boolean>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason));
      })),
    });
    const first = pageModelCall(d1, BOARD, { prompt: 'x' }, asking.signal);
    asking.abort(new Error('tab closed'));
    await expect(first).rejects.toThrow('tab closed');
    expect(d1.run).not.toHaveBeenCalled();

    const running = new AbortController();
    let runSignal: AbortSignal | undefined;
    const d2 = deps({
      granted: vi.fn(async () => true),
      run: vi.fn((_call: PageModelCall, signal: AbortSignal) => new Promise<string | undefined>((resolve) => {
        runSignal = signal;
        signal.addEventListener('abort', () => resolve(undefined));
      })),
    });
    const second = pageModelCall(d2, BOARD, { prompt: 'x' }, running.signal);
    await vi.waitFor(() => expect(runSignal).toBeDefined());
    running.abort(new Error('page navigated'));
    await expect(second).rejects.toThrow('page navigated');
    expect(runSignal?.aborted).toBe(true);
  });

  it('refuses a second call of the same artifact while one is in flight, and takes the next once it ended', async () => {
    let finish!: (reply: string) => void;
    const d = deps({ granted: vi.fn(async () => true), run: vi.fn(() => new Promise<string | undefined>((resolve) => { finish = resolve; })) });
    const first = pageModelCall(d, BOARD, { prompt: 'x' }, live());
    await expect(pageModelCall(d, BOARD, { prompt: 'y' }, live())).rejects.toThrow('already running');
    expect(await pageModelCall(deps({ granted: vi.fn(async () => true) }), `${BOARD}2`, { prompt: 'z' }, live())).toEqual({ reply: 'the reply' });
    await vi.waitFor(() => expect(d.run).toHaveBeenCalledTimes(1));
    finish('done');
    expect(await first).toEqual({ reply: 'done' });
    expect(await pageModelCall(deps(), BOARD, { prompt: 'again' }, live())).toEqual({ reply: 'the reply' });
  });

  it("gives the model core's preamble, then the page's system text", () => {
    expect(pageSystemPrompt()).toMatch(/^You answer one request from an HTML page/);
    expect(pageSystemPrompt('Be short')).toBe(`${pageSystemPrompt()}\n\nBe short`);
  });

  it('throws for a prompt or system text past its bound, or a maxTokens below 1, before anything else', async () => {
    const d = deps();
    await expect(pageModelCall(d, BOARD, { prompt: 'x'.repeat(64 * 1024 + 1) }, live())).rejects.toThrow('prompt');
    await expect(pageModelCall(d, BOARD, { prompt: 'x', system: 'x'.repeat(8 * 1024 + 1) }, live())).rejects.toThrow('system');
    await expect(pageModelCall(d, BOARD, { prompt: 'x', maxTokens: 0 }, live())).rejects.toThrow('maxTokens');
    expect(d.refused).not.toHaveBeenCalled();
  });
});

describe('the access grants in meta.json', () => {
  const CHAT = '0190a0b1-0000-7000-8000-000000000901';
  const OWN = `${CHAT}.board`;
  const OTHER = '0190a0b1-0000-7000-8000-000000000902.board';
  const metaFile = (artifactId: string) => path.join(artifactFolderOf(artifactId), 'meta.json');
  let project: string;

  beforeEach(() => {
    fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
    project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-page-grants-')));
  });
  afterEach(() => fs.rmSync(project, { recursive: true, force: true }));

  function artifacts(): SessionArtifacts {
    return new SessionArtifacts({
      platform: { settings: { get: (_key: string, fallback?: unknown) => fallback } as never, artifactPages: {} as never },
      cwd: () => project, chatId: () => CHAT, isDesignChat: () => false, panelId: () => 'panel-1', emit: () => undefined,
      branch: () => [], chatTitle: () => undefined, appendTurn: () => true,
    });
  }

  function writeMeta(artifactId: string, fields: Record<string, unknown> = {}): void {
    fs.mkdirSync(artifactFolderOf(artifactId), { recursive: true });
    fs.writeFileSync(path.join(artifactFolderOf(artifactId), INDEX_FILE), '<title>Board</title>');
    fs.writeFileSync(metaFile(artifactId), JSON.stringify({
      schemaVersion: 1, title: 'Board', project: { key: 'elsewhere', path: '/elsewhere', name: 'elsewhere' }, chatId: CHAT,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', grants: [], ...fields,
    }));
  }
  const meta = (artifactId: string) => JSON.parse(fs.readFileSync(metaFile(artifactId), 'utf8')) as Record<string, unknown>;

  it('adds the model grant once, keeping every other field and updatedAt, and a reset empties every grant', async () => {
    writeMeta(OWN, { imported: { at: 1, file: 'b.damocles-artifact', originalTitle: 'Board' }, grants: [{ kind: 'tool', name: 'later' }] });
    const chat = artifacts();
    expect(await chat.access(OWN)).toEqual({ grants: [{ kind: 'tool', name: 'later' }] });
    await chat.grantAccess(OWN, { kind: 'model' });
    await chat.grantAccess(OWN, { kind: 'model' });
    expect(meta(OWN)).toMatchObject({ updatedAt: '2026-01-02T00:00:00.000Z', imported: { file: 'b.damocles-artifact' }, grants: [{ kind: 'tool', name: 'later' }, { kind: 'model' }] });
    expect(await chat.access(OWN)).toEqual({ grants: [{ kind: 'tool', name: 'later' }, { kind: 'model' }] });
    await chat.resetAccess(OWN);
    expect(meta(OWN)).toMatchObject({ updatedAt: '2026-01-02T00:00:00.000Z', grants: [] });
    expect(await chat.access(OWN)).toEqual({ grants: [] });
  });

  it('stores no grant in a meta.json that is not core\'s, and refuses an artifact the chat may not open', async () => {
    writeMeta(OWN);
    fs.writeFileSync(metaFile(OWN), 'not json');
    const chat = artifacts();
    await chat.grantAccess(OWN, { kind: 'model' });
    expect(fs.readFileSync(metaFile(OWN), 'utf8')).toBe('not json');
    expect(await chat.access(OWN)).toEqual({ grants: [] });
    writeMeta(OTHER);
    await expect(chat.access(OTHER)).rejects.toThrow('may not open');
    await expect(chat.grantAccess(OTHER, { kind: 'model' })).rejects.toThrow('may not open');
    await expect(chat.resetAccess(OTHER)).rejects.toThrow('may not open');
    expect(meta(OTHER)['grants']).toEqual([]);
  });
});
