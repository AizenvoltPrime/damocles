import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiCodingAgentModule } from '../../pi-session/pi-loader';
import type { RunLifecycle } from '../../pi-session/run-lifecycle';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { createVsCodeFileConfinement } from '../../../vscode/platform/file-confinement';
import { createImportAssetTool, type ImportAssetDeps } from '../../design/tools/design-chat-tools';
import { IMPORT_ASSET_PATH_REFUSAL } from '../../design/citations';
import { folderKey } from '../../workspace-folders/folder-key';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { sha256Of } from '../../page-folders/content-store';
import { createArtifactMeta } from '../artifact-meta';
import { ARTIFACT_NAMED_FORMS, artifactFolderOf } from '../artifact-paths';
import { readManifest } from '../artifact-versions';
import { ARTIFACT_TURN_ENTRY } from '../artifact-turns';
import { SessionArtifacts } from '../session-artifacts';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn(async (_host: string, _options: unknown) => [{ address: '93.184.215.14', family: 4 }]) }));
vi.mock('node:dns/promises', async (importOriginal) => ({ ...await importOriginal<typeof import('node:dns/promises')>(), lookup }));
vi.mock('undici', async (importOriginal) => (await import('../../pi-session/web-access/__tests__/support/undici-through-global-fetch')).undiciThroughGlobalFetch(await importOriginal()));

const CHAT = '0190a0b1-0000-7000-8000-000000000a01';
const OTHER = '0190a0b1-0000-7000-8000-000000000a02';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-import-asset-')));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const pi = { defineTool: (definition: unknown) => definition } as unknown as PiCodingAgentModule;

type Tool = { name: string; execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: { type: string; text: string }[]; details: unknown }> };
type Listener = (event: unknown) => void;

function fakeSession(): AgentSession & { emit(event: unknown): void; readonly appended: { customType: string; data: unknown }[]; readonly branch: unknown[] } {
  const listeners = new Set<Listener>();
  const appended: { customType: string; data: unknown }[] = [];
  const branch: unknown[] = [];
  const session = {
    sessionId: 'session-import',
    appended,
    branch,
    subscribe: (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event: unknown) => { for (const listener of [...listeners]) listener(event); },
    sessionManager: {
      appendCustomEntry: (customType: string, data: unknown) => { appended.push({ customType, data }); },
      getBranch: () => branch,
    },
  };
  return session as unknown as ReturnType<typeof fakeSession>;
}

/** A user message as pi delivers it: its message_end listeners run, then pi persists the same object as the entry `id`. */
function prompt(session: ReturnType<typeof fakeSession>, id: string): void {
  const message = { role: 'user', content: [{ type: 'text', text: id }] };
  session.emit({ type: 'message_end', message });
  session.branch.push({ type: 'message', id, message });
}

function fakeRun(session: ReturnType<typeof fakeSession>): RunLifecycle {
  return {
    onChange: (listener: Listener) => session.subscribe((event: unknown) => {
      if (['agent_start', 'agent_end', 'agent_settled'].includes((event as { type: string }).type)) listener(event);
    }),
  } as unknown as RunLifecycle;
}

/** A main chat's ImportAsset, wired to its artifacts as pi-session wires it, and the session pi runs and reports its calls on. */
function mainChat(isDesignChat = false) {
  const posted: ExtensionToWebviewMessage[] = [];
  const versions: { artifactId: string; version: number }[] = [];
  const session = fakeSession();
  const artifacts = new SessionArtifacts({
    platform: {
      settings: { get: (_key: string, fallback?: unknown) => fallback } as never,
      artifactPages: { open: async () => undefined, changed: () => undefined, openGallery: async () => undefined, versionsChanged: (event: { artifactId: string; version: number }) => { versions.push(event); }, check: async () => ({ errors: [], violations: [] }), render: () => Promise.reject(new Error('no render in this test')) },
    },
    cwd: () => PROJECT,
    chatId: () => CHAT,
    isDesignChat: () => isDesignChat,
    panelId: () => 'panel-1',
    emit: (message) => posted.push(message),
    branch: () => [],
    chatTitle: () => 'Release planning',
    appendTurn: (_sessionId, data) => {
      session.sessionManager.appendCustomEntry(ARTIFACT_TURN_ENTRY, data);
      return true;
    },
  });
  artifacts.track(session, fakeRun(session));
  const deps: ImportAssetDeps = {
    role: () => undefined,
    enabled: () => true,
    cwd: PROJECT,
    confinement: createVsCodeFileConfinement(),
    render: () => undefined,
    webToolsEnabled: () => true,
    webHostFilter: async () => () => false,
    importArtifactAsset: (request, read) => artifacts.importAsset(request, read),
  };
  const tool = createImportAssetTool(pi, deps) as unknown as Tool;
  /** Runs the call as pi does: the tool, then its end event. */
  const run = async (id: string, params: Record<string, unknown>) => {
    try {
      return await tool.execute(id, params, new AbortController().signal, undefined, { sessionManager: { getSessionId: () => session.sessionId } });
    } finally {
      session.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'ImportAsset', result: {}, isError: false });
    }
  };
  return { artifacts, session, posted, versions, run, tool };
}

/** Chat `chatId`'s artifact `name` with its page, its meta.json naming `projectKey`. */
async function page(chatId: string, name: string, projectKey = folderKey(PROJECT)): Promise<string> {
  const folder = artifactFolderOf(`${chatId}.${name}`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'index.html'), '<title>Dashboard</title><img src="assets/logo.png">');
  await createArtifactMeta(folder, { title: 'Dashboard', project: { key: projectKey, path: PROJECT, name: 'p' }, chatId });
  return folder;
}

function stubFetch(body: Buffer): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': 'image/png' } })));
}

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});
afterEach(() => vi.unstubAllGlobals());

describe('ImportAsset into an artifact', () => {
  it('copies an image from a file into assets/, cards it as an artifact write, checks the page and records a version', async () => {
    const folder = await page(CHAT, 'dashboard');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    const chat = mainChat();
    prompt(chat.session, 'user-1');
    chat.session.emit({ type: 'agent_start' });
    const result = await chat.run('import-1', { file: path.join(PROJECT, 'logo.png'), artifact: 'dashboard' });
    expect(result.details).toMatchObject({ asset: 'assets/logo.png', bytes: PNG.length });
    expect(fs.readFileSync(path.join(folder, 'assets', 'logo.png'))).toEqual(PNG);
    await vi.waitFor(() => expect(chat.posted).toContainEqual({ type: 'toolMetadata', toolUseId: 'import-1', metadata: { artifact: expect.objectContaining({ artifactId: `${CHAT}.dashboard`, relPath: 'assets/logo.png', created: false }) } }));
    expect((await chat.artifacts.checkCandidates())?.pages.map((candidate) => candidate.artifactId)).toEqual([`${CHAT}.dashboard`]);
    chat.session.emit({ type: 'agent_settled', aborted: false });
    await vi.waitFor(() => expect(chat.versions).toEqual([{ artifactId: `${CHAT}.dashboard`, version: 1 }]));
    expect((await readManifest(folder, 1))?.files.map((file) => file.path)).toEqual(['assets/logo.png', 'index.html']);
    await vi.waitFor(() => expect(chat.session.appended).toMatchObject([{ data: { userEntryId: 'user-1', tools: [{ toolCallId: 'import-1' }] } }]));
  });

  it('copies an image from an https URL into the artifact its id names', async () => {
    const folder = await page(CHAT, 'dashboard');
    stubFetch(PNG);
    const chat = mainChat();
    expect((await chat.run('import-2', { url: 'https://images.example.com/brand/logo.png', artifact: `${CHAT}.dashboard` })).details).toMatchObject({ asset: 'assets/logo.png' });
    expect(fs.readFileSync(path.join(folder, 'assets', 'logo.png'))).toEqual(PNG);
    await vi.waitFor(() => expect(chat.posted).toContainEqual({ type: 'toolMetadata', toolUseId: 'import-2', metadata: { artifact: expect.objectContaining({ relPath: 'assets/logo.png' }) } }));
  });

  it("refuses another chat's artifact of another project, and one with no meta.json, writing nothing", async () => {
    const other = await page(OTHER, 'theirs', 'another-project');
    const bare = artifactFolderOf(`${OTHER}.bare`);
    fs.mkdirSync(bare, { recursive: true });
    fs.writeFileSync(path.join(bare, 'index.html'), '<title>x</title>');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    const chat = mainChat();
    await expect(chat.run('import-3', { path: 'logo.png', artifact: `${OTHER}.theirs` })).rejects.toThrow('belongs to an artifact of another project');
    await expect(chat.run('import-4', { path: 'logo.png', artifact: `${OTHER}.bare` })).rejects.toThrow("another chat's artifact folder");
    expect(fs.existsSync(path.join(other, 'assets'))).toBe(false);
    expect(fs.existsSync(path.join(bare, 'assets'))).toBe(false);
  });

  it('numbers a device name the artifact write rule refuses, and refuses an artifact name that names no artifact and one with no page yet', async () => {
    const folder = await page(CHAT, 'dashboard');
    stubFetch(PNG);
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    const chat = mainChat();
    expect((await chat.run('import-5', { url: 'https://images.example.com/con.png', artifact: 'dashboard' })).details).toMatchObject({ asset: 'assets/con-2.png' });
    expect(fs.existsSync(path.join(folder, 'assets', 'con.png'))).toBe(false);
    for (const artifact of ['../dashboard', 'Dashboard', `${CHAT}.dash/board`]) {
      await expect(chat.run(`import-${artifact}`, { path: 'logo.png', artifact }), artifact).rejects.toThrow('ImportAsset copied nothing');
    }
    await expect(chat.run('import-6', { path: 'logo.png', artifact: 'later' })).rejects.toThrow('index.html');
    expect(fs.existsSync(artifactFolderOf(`${CHAT}.later`))).toBe(false);
  });

  it('refuses an import past the files a version of the artifact holds', async () => {
    const folder = await page(CHAT, 'dashboard');
    fs.mkdirSync(path.join(folder, 'assets'), { recursive: true });
    for (let k = 0; k < 255; k++) fs.writeFileSync(path.join(folder, 'assets', `f${k}.txt`), '');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    await expect(mainChat().run('import-7', { path: 'logo.png', artifact: 'dashboard' })).rejects.toThrow('256');
    expect(fs.existsSync(path.join(folder, 'assets', 'logo.png'))).toBe(false);
  });

  it('refuses a project path a Read rule would read as another file, copying nothing', async () => {
    const folder = await page(CHAT, 'dashboard');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    const chat = mainChat();
    for (const spelled of [' logo.png', 'logo.png ', '@logo.png', ...(process.platform === 'win32' ? [] : ['.\\logo.png'])]) {
      await expect(chat.run(`import-${spelled}`, { path: spelled, artifact: 'dashboard' }), spelled).rejects.toThrow("ImportAsset's path names a project file relative to the working folder");
    }
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('copies a library from a pinned URL byte for byte, naming its source and sha256 in the result and its details', async () => {
    const folder = await page(CHAT, 'dashboard');
    const library = Buffer.from('!function(){"use strict";window.Chart=function(){}}();\n');
    stubFetch(library);
    const url = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js';
    const result = await mainChat().run('import-9', { url, artifact: 'dashboard' });
    const sha256 = sha256Of(library);
    expect(result.details).toEqual({ asset: 'assets/chart.umd.min.js', bytes: library.length, source: url, sha256 });
    expect(result.content[0]!.text).toContain(url);
    expect(result.content[0]!.text).toContain(sha256);
    expect(fs.readFileSync(path.join(folder, 'assets', 'chart.umd.min.js'))).toEqual(library);
  });

  it('refuses a library whose bytes its name does not say, writing nothing', async () => {
    const folder = await page(CHAT, 'dashboard');
    fs.writeFileSync(path.join(PROJECT, 'chart.js'), PNG);
    await expect(mainChat().run('import-10', { path: 'chart.js', artifact: 'dashboard' })).rejects.toThrow('ImportAsset copied nothing: chart.js is named .js but is not UTF-8 text');
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('ends each reason it copied nothing exactly once: a sentence as given, a clause with a period', async () => {
    await page(CHAT, 'dashboard');
    await page(OTHER, 'theirs', 'another-project');
    const full = await page(CHAT, 'full');
    fs.mkdirSync(path.join(full, 'assets'), { recursive: true });
    for (let k = 0; k < 255; k++) fs.writeFileSync(path.join(full, 'assets', `f${k}.txt`), '');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    fs.writeFileSync(path.join(PROJECT, 'chart.js'), PNG);
    const sentences: [Record<string, unknown>, string][] = [
      [{ path: '@logo.png', artifact: 'dashboard' }, IMPORT_ASSET_PATH_REFUSAL],
      [{ path: 'logo.png', artifact: `${OTHER}.theirs` }, `${path.join(artifactFolderOf(`${OTHER}.theirs`), 'assets', 'index.html')} belongs to an artifact of another project, which this chat may not change.`],
    ];
    const clauses: [Record<string, unknown>, string][] = [
      [{ path: 'logo.png', artifact: 'a/b' }, `"a/b" names no artifact: name it by ${ARTIFACT_NAMED_FORMS}`],
      [{ path: 'logo.png', artifact: 'later' }, `${CHAT}.later has no index.html yet: write its page first, then import into it`],
      [{ path: 'missing.png', artifact: 'dashboard' }, 'missing.png does not exist'],
      [{ path: 'chart.js', artifact: 'dashboard' }, 'chart.js is named .js but is not UTF-8 text without NUL bytes, so it was not copied'],
      [{ path: 'logo.png', artifact: 'full' }, 'the artifact would hold more than 256 files, the most a version records'],
      [{ url: 'http://images.example.com/logo.png', artifact: 'dashboard' }, 'http://images.example.com/logo.png is not an https URL'],
      [{ url: 'https://10.0.0.5/logo.png', artifact: 'dashboard' }, 'Blocked private address: 10.0.0.5'],
    ];
    const refusals = [...sentences, ...clauses.map(([params, clause]): [Record<string, unknown>, string] => [params, `${clause}.`])];
    const chat = mainChat();
    const messages: string[] = [];
    for (const [k, [params]] of refusals.entries()) messages.push(await chat.run(`refused-${k}`, params).then(() => 'copied', (err: Error) => err.message));
    messages.push(await mainChat(true).run('refused-design', { path: 'logo.png', artifact: 'dashboard' }).then(() => 'copied', (err: Error) => err.message));
    expect(messages).toEqual([...refusals.map(([, reason]) => `ImportAsset copied nothing: ${reason}`), 'ImportAsset copied nothing: A design chat writes only its own design, so it writes no artifacts.']);
  });

  // another chat's artifact of the project, which no sweep of the chat's own folder finds
  it("files a nested agent's import under its own session, so the parent run's check and version take it", async () => {
    const folder = await page(OTHER, 'shared');
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    const chat = mainChat();
    const nested = Object.assign(fakeSession(), { sessionId: 'session-nested' });
    chat.artifacts.trackNested(nested);
    prompt(chat.session, 'user-1');
    chat.session.emit({ type: 'agent_start' });
    const ctx = { sessionManager: { getSessionId: () => nested.sessionId } };
    await chat.tool.execute('nested-import-1', { file: path.join(PROJECT, 'logo.png'), artifact: `${OTHER}.shared` }, new AbortController().signal, undefined, ctx);
    nested.emit({ type: 'tool_execution_end', toolCallId: 'nested-import-1', toolName: 'ImportAsset', result: {}, isError: false });
    expect((await chat.artifacts.checkCandidates())?.pages.map((candidate) => candidate.artifactId)).toEqual([`${OTHER}.shared`]);
    chat.session.emit({ type: 'agent_settled', aborted: false });
    await vi.waitFor(() => expect(chat.versions).toEqual([{ artifactId: `${OTHER}.shared`, version: 1 }]));
    expect((await readManifest(folder, 1))?.files.map((file) => file.path)).toEqual(['assets/logo.png', 'index.html']);
  });

  it('asks for an artifact outside a design chat', async () => {
    fs.writeFileSync(path.join(PROJECT, 'logo.png'), PNG);
    await expect(mainChat().run('import-8', { path: 'logo.png' })).rejects.toThrow('artifact');
  });
});
