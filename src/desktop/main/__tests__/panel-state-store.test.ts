import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BROWSER_URL_LENGTH } from '../../../shared/typed-address';
import { MAX_DESIGN_ID_CHARS } from '../../../shared/design-paths';
import { MAX_ARTIFACT_TABS, MAX_DESIGN_TABS } from '../../preload/shell-channels';
import { NO_PAGES, PANEL_STATE_FILE, PanelStateStore, parseHeldPrompt } from '../panel-state-store';
import { flushAcrossHeldRename } from '../../../__mocks__/held-rename';

const CHAT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ARTIFACT = `${CHAT}.release-dashboard`;

let dir: string;
let lines: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-panels-'));
  lines = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const log = (line: string): void => {
  lines.push(line);
};

async function settled(): Promise<void> {
  // Writes are queued through the cross-process writer; wait for the file to settle.
  await new Promise((resolve) => setTimeout(resolve, 200));
}

async function reopened(): Promise<PanelStateStore> {
  await settled();
  return new PanelStateStore(dir, log);
}

function writeFile(content: unknown): void {
  fs.writeFileSync(path.join(dir, PANEL_STATE_FILE), JSON.stringify(content));
}

describe('PanelStateStore v2', () => {
  it('keeps the loaded chats, their states and the selection across a reopen', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { workspaceFolderKey: 'k1' } });
    store.set({ panelId: 'b', state: null });
    store.select({ projectKey: 'k1', panelId: 'a', sessionId: 's1' });
    store.set({ panelId: 'b', state: { sessionId: 's2' } });

    const next = await reopened();
    expect(next.list().map((chat) => chat.panelId)).toEqual(['a', 'b']);
    expect(next.get('b')).toEqual({ panelId: 'b', state: { sessionId: 's2' }, browser: NO_PAGES });
    expect(next.selected()).toEqual({ projectKey: 'k1', panelId: 'a', sessionId: 's1' });
  });

  it('lands a burst of changes in one write of the latest state, as a page that navigates in a loop makes them', async () => {
    const store = new PanelStateStore(dir, log);
    const renames = vi.spyOn(fs.promises, 'rename');
    try {
      for (let index = 0; index < 50; index++) store.set({ panelId: 'a', state: { sessionId: `s${index}` } });
      await store.flush();
      expect(renames.mock.calls.filter(([, to]) => String(to).endsWith(PANEL_STATE_FILE))).toHaveLength(1);
      expect(new PanelStateStore(dir, log).get('a')?.state).toEqual({ sessionId: 's49' });
    } finally {
      renames.mockRestore();
    }
  });

  it('flush settles once every write started so far has landed, failed ones included', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { sessionId: 's1' } });
    store.set({ panelId: 'a', state: { sessionId: 's2' } });
    await store.flush();
    expect(new PanelStateStore(dir, log).get('a')?.state).toEqual({ sessionId: 's2' });

    // A file where the folder was makes the next write fail.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, '');
    store.set({ panelId: 'a', state: { sessionId: 's3' } });
    await expect(store.flush()).resolves.toBeUndefined();
    expect(lines.some((line) => line.startsWith('[panels] failed to write'))).toBe(true);
    fs.rmSync(dir, { force: true });
    fs.mkdirSync(dir);
  });

  it('flush waits for a write in flight and for one queued while it waits', async () => {
    const store = new PanelStateStore(dir, log);
    const onDisk = await flushAcrossHeldRename(path.join(dir, PANEL_STATE_FILE), {
      first: () => store.set({ panelId: 'a', state: { sessionId: 's1' } }),
      flush: () => store.flush(),
      second: () => store.set({ panelId: 'a', state: { sessionId: 's2' } }),
      onDisk: () => new PanelStateStore(dir, log).get('a')?.state,
    });
    expect(onDisk).toEqual({ sessionId: 's2' });
  });

  it('writes version 2 with the selection and each chat flat', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { sessionId: 's' } });
    store.setPages('a', { pages: ['https://a.example/'], activePage: 0 });
    store.select({ projectKey: 'k1', sessionId: 's', panelId: 'a' });
    await settled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8'))).toEqual({
      version: 2,
      selected: { projectKey: 'k1', sessionId: 's', panelId: 'a' },
      chats: [{ panelId: 'a', state: { sessionId: 's' }, pages: ['https://a.example/'], activePage: 0 }],
    });
  });

  it('round-trips each chat\'s pages, and a state update keeps them', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: null });
    store.set({ panelId: 'b', state: null });
    store.setPages('a', { pages: ['https://a.example/', 'about:blank'], activePage: 1 });
    store.set({ panelId: 'a', state: { sessionId: 's' } });
    store.setPages('missing', { pages: ['https://x.example/'] });

    const next = await reopened();
    expect(next.get('a')?.browser).toEqual({ pages: ['https://a.example/', 'about:blank'], activePage: 1 });
    expect(next.get('a')?.state).toEqual({ sessionId: 's' });
    expect(next.get('b')?.browser).toEqual(NO_PAGES);
    expect(next.get('missing')).toBeUndefined();
  });

  it('reads a file that still carries the retired pane fields and writes it without them', async () => {
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: ['https://a.example/'], activePage: 0, paneOpen: true, paneMaximized: true }], paneWidth: 612 });
    const store = new PanelStateStore(dir, log);
    expect(store.get('a')).toEqual({ panelId: 'a', state: null, browser: { pages: ['https://a.example/'], activePage: 0 } });
    expect(lines).toEqual([]);
    store.set({ panelId: 'a', state: { sessionId: 's' } });
    await settled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8'))).toEqual({
      version: 2,
      chats: [{ panelId: 'a', state: { sessionId: 's' }, pages: ['https://a.example/'], activePage: 0 }],
    });
  });

  it('keeps a held prompt of a chat across a state update and a reopen until it is cleared, and drops a malformed one', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { workspaceFolderKey: 'p' } });
    const held = [{ type: 'text' as const, text: 'Fix the login' }, { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'AAAA' } }];
    store.setHeldPrompt('a', held);
    store.set({ panelId: 'a', state: { workspaceFolderKey: 'p' } });
    await store.flush();
    const again = new PanelStateStore(dir, log);
    expect(again.get('a')?.heldPrompt).toEqual(held);
    again.setHeldPrompt('a', undefined);
    await again.flush();
    expect(new PanelStateStore(dir, log).get('a')).toEqual({ panelId: 'a', state: { workspaceFolderKey: 'p' }, browser: NO_PAGES });
    writeFile({ version: 2, chats: [{ panelId: 'b', state: null, pages: [], heldPrompt: [{ type: 'script', text: 'x' }] }] });
    expect(new PanelStateStore(dir, log).get('b')).toEqual({ panelId: 'b', state: null, browser: NO_PAGES });
    expect(lines).toContain('[panels] chat b: dropping a malformed held prompt');
    // a block keeps only the fields of its kind
    writeFile({ version: 2, chats: [{ panelId: 'c', state: null, pages: [], heldPrompt: [{ type: 'text', text: 'x', extra: 1 }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA', url: 'u' }, cache: true }] }] });
    expect(new PanelStateStore(dir, log).get('c')?.heldPrompt).toEqual([{ type: 'text', text: 'x' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
  });

  it('keeps a design preview screenshot\'s origin in a held prompt, which keeps it out of the design references, and drops one it does not know', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } } as const;
    expect(parseHeldPrompt([{ ...image, origin: 'designPreview' }, { ...image, origin: 'upload' }])).toEqual([{ ...image, origin: 'designPreview' }, image]);
  });

  it('keeps a chat\'s design tabs and held prompt across a state update, and its tabs across a reopen', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: null });
    // any one-segment id persists: a core's <chat id>.<name> and an older core's id alike
    const tabs = [{ designId: 'parent-1.design', relPath: 'screens/S1.html', width: 1280, state: 'empty', provenance: true }, { designId: 'contacts-1a2b3c4d', relPath: 'screens/S2.html' }];
    const held = [{ type: 'text' as const, text: 'Fix the login' }];
    store.setDesignTabs('a', tabs);
    store.setHeldPrompt('a', held);
    store.set({ panelId: 'a', state: { sessionId: 's' } });
    expect(store.get('a')).toEqual({ panelId: 'a', state: { sessionId: 's' }, browser: NO_PAGES, designTabs: tabs, heldPrompt: held });
    await store.flush();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).chats[0].designTabs).toEqual(tabs);
    expect(new PanelStateStore(dir, log).get('a')).toEqual({ panelId: 'a', state: { sessionId: 's' }, browser: NO_PAGES, designTabs: tabs, heldPrompt: held });
    store.setDesignTabs('a', []);
    await store.flush();
    expect(new PanelStateStore(dir, log).get('a')?.designTabs).toBeUndefined();
  });

  it('ignores design tabs for a chat it does not hold, and keeps at most MAX_DESIGN_TABS of a chat', async () => {
    const store = new PanelStateStore(dir, log);
    store.setDesignTabs('missing', [{ designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html' }]);
    expect(store.get('missing')).toBeUndefined();
    store.set({ panelId: 'a', state: null });
    const many = Array.from({ length: MAX_DESIGN_TABS + 1 }, (_, index) => ({ designId: 'contacts-1a2b3c4d', relPath: `screens/S${index}.html` }));
    store.setDesignTabs('a', many);
    expect(store.get('a')?.designTabs).toEqual(many.slice(0, MAX_DESIGN_TABS));
    writeFile({ version: 2, chats: [{ panelId: 'b', state: null, pages: [], designTabs: many }] });
    expect(new PanelStateStore(dir, log).get('b')?.designTabs).toEqual(many.slice(0, MAX_DESIGN_TABS));
  });

  it('reads an older file with no design tabs, and drops each malformed tab, or only a tab\'s malformed width, state or provenance', () => {
    writeFile({ version: 2, chats: [{ panelId: 'old', state: null, pages: [] }] });
    expect(new PanelStateStore(dir, log).get('old')).toEqual({ panelId: 'old', state: null, browser: NO_PAGES });
    const tab = { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html' };
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [], designTabs: 'tabs' }] });
    expect(new PanelStateStore(dir, log).get('a')?.designTabs).toBeUndefined();
    expect(lines).toContain('[panels] chat a: dropping malformed design tabs');
    lines.length = 0;
    const dropped = [
      'tab',
      { relPath: tab.relPath },
      { ...tab, designId: '../x' },
      // one character past the core protocol's design id, which every design.info of the tab would fail on
      { ...tab, designId: 'd'.repeat(MAX_DESIGN_ID_CHARS + 1) },
      { ...tab, relPath: '/etc/passwd' },
      { ...tab, relPath: 'screens/../../x.html' },
      { ...tab, relPath: 'screens/CON.html' },
      { ...tab, relPath: `screens/${'a'.repeat(4096)}.html` },
    ];
    const kept = [
      { ...tab, designId: 'd'.repeat(MAX_DESIGN_ID_CHARS) },
      { ...tab, relPath: 'screens/S2.html', width: 12.5, state: 'x'.repeat(65), provenance: 'yes' },
      { ...tab, relPath: 'screens/S3.html', width: 100_000, state: 'two words' },
      { ...tab, relPath: 'screens/S4.html', width: 390, state: 'empty', provenance: true },
    ];
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [], designTabs: [...dropped, ...kept] }] });
    expect(new PanelStateStore(dir, log).get('a')?.designTabs).toEqual([
      { ...tab, designId: 'd'.repeat(MAX_DESIGN_ID_CHARS) },
      { ...tab, relPath: 'screens/S2.html' },
      { ...tab, relPath: 'screens/S3.html' },
      { ...tab, relPath: 'screens/S4.html', width: 390, state: 'empty', provenance: true },
    ]);
    expect(lines).toEqual(Array.from({ length: dropped.length }, () => '[panels] chat a: dropping a malformed design tab'));
  });

  it('keeps each page\'s and design tab\'s id with it, and drops a malformed or repeated id with a log line, keeping its tab', async () => {
    const [one, two, three] = ['0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a', '1c6a9e0f-3b7d-4d2f-8b54-6e3a1f8d2c3b', '2d7b0f1a-4c8e-4e3a-9c65-7f4b2a9e3d4c'];
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: null });
    store.setPages('a', { pages: ['https://a.example/', 'about:blank'], ids: [one, two], activePage: 1 });
    const design = { designId: 'contacts-1a2b3c4d', relPath: 'screens/S1.html' };
    store.setDesignTabs('a', [{ ...design, id: three }]);
    await store.flush();
    expect(new PanelStateStore(dir, log).get('a')).toMatchObject({ browser: { pages: ['https://a.example/', 'about:blank'], ids: [one, two], activePage: 1 }, designTabs: [{ ...design, id: three }] });

    // an id stays with its page when a malformed page before it is dropped
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: ['https://a.example/', 42, 'https://b.example/'], pageIds: [one, two, three] }] });
    expect(new PanelStateStore(dir, log).get('a')?.browser).toEqual({ pages: ['https://a.example/', 'https://b.example/'], ids: [one, three] });
    for (const pageIds of [[one], [one, 'x'], [one, one], 'ids']) {
      lines = [];
      writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: ['https://a.example/', 'https://b.example/'], pageIds }] });
      expect(new PanelStateStore(dir, log).get('a')?.browser, JSON.stringify(pageIds)).toEqual({ pages: ['https://a.example/', 'https://b.example/'] });
      expect(lines).toEqual(['[panels] chat a: dropping malformed page ids']);
    }

    lines = [];
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [], designTabs: [{ ...design, id: one }, { ...design, id: 'x' }, { ...design, id: one }] }] });
    expect(new PanelStateStore(dir, log).get('a')?.designTabs).toEqual([{ ...design, id: one }, design, design]);
    expect(lines).toEqual(['[panels] chat a: dropping the malformed id of a design tab', '[panels] chat a: dropping the malformed id of a design tab']);
  });

  it("keeps a chat's artifact tabs across a state update and a reopen, at most MAX_ARTIFACT_TABS of them", async () => {
    const store = new PanelStateStore(dir, log);
    store.setArtifactTabs('missing', [{ artifactId: ARTIFACT }]);
    expect(store.get('missing')).toBeUndefined();
    store.set({ panelId: 'a', state: null });
    const many = Array.from({ length: MAX_ARTIFACT_TABS + 1 }, (_, index) => ({ artifactId: `${CHAT}.page-${index}` }));
    store.setArtifactTabs('a', many);
    store.set({ panelId: 'a', state: { sessionId: 's' } });
    expect(store.get('a')).toEqual({ panelId: 'a', state: { sessionId: 's' }, browser: NO_PAGES, artifactTabs: many.slice(0, MAX_ARTIFACT_TABS) });
    await store.flush();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).chats[0].artifactTabs).toEqual(many.slice(0, MAX_ARTIFACT_TABS));
    writeFile({ version: 2, chats: [{ panelId: 'b', state: null, pages: [], artifactTabs: many }] });
    expect(new PanelStateStore(dir, log).get('b')?.artifactTabs).toEqual(many.slice(0, MAX_ARTIFACT_TABS));
    store.setArtifactTabs('a', []);
    await store.flush();
    expect(new PanelStateStore(dir, log).get('a')?.artifactTabs).toBeUndefined();
  });

  it('drops malformed artifact tabs, and a tab that repeats an earlier artifact, as it drops design tabs', () => {
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [], artifactTabs: { artifactId: ARTIFACT } }] });
    expect(new PanelStateStore(dir, log).get('a')?.artifactTabs).toBeUndefined();
    expect(lines).toContain('[panels] chat a: dropping malformed artifact tabs');
    lines.length = 0;
    const dropped = [
      ARTIFACT,
      {},
      { artifactId: 'release-dashboard' },
      { artifactId: `${CHAT}.Release` },
      { artifactId: `${CHAT}.con` },
      { artifactId: `${CHAT}.a/b` },
      { artifactId: `../${ARTIFACT}` },
      { artifactId: `${CHAT}.${'a'.repeat(65)}` },
      { artifactId: ARTIFACT },
    ];
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [], artifactTabs: [{ artifactId: ARTIFACT }, ...dropped] }] });
    expect(new PanelStateStore(dir, log).get('a')?.artifactTabs).toEqual([{ artifactId: ARTIFACT }]);
    expect(lines).toEqual(Array.from({ length: dropped.length }, () => '[panels] chat a: dropping a malformed artifact tab'));
  });

  it('keeps the selected project and session when the selected chat unloads', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: null });
    store.select({ projectKey: 'k1', panelId: 'a', sessionId: 's' });
    store.delete('a');
    expect(store.selected()).toEqual({ projectKey: 'k1', sessionId: 's' });
    const next = await reopened();
    expect(next.list()).toEqual([]);
    expect(next.selected()).toEqual({ projectKey: 'k1', sessionId: 's' });
  });

  it('drops a selected panel that is not saved, a malformed selection and malformed chats with a log line', () => {
    writeFile({
      version: 2,
      selected: { projectKey: 'k1', panelId: 'zz', sessionId: 7 },
      chats: [
        { panelId: 'a', state: null, pages: ['https://ok.example/', 42, '', 'x'.repeat(MAX_BROWSER_URL_LENGTH + 1), 'https://two.example/'], activePage: 4, paneOpen: true },
        { panelId: '../evil', state: null },
        { panelId: 'b', state: 'not an object', pages: 'nonsense' },
        { panelId: 'a', state: null },
        'junk',
      ],
    });
    const store = new PanelStateStore(dir, log);
    expect(store.list().map((chat) => chat.panelId)).toEqual(['a', 'b']);
    expect(store.get('a')?.browser).toEqual({ pages: ['https://ok.example/', 'https://two.example/'], activePage: 1 });
    expect(store.get('b')).toEqual({ panelId: 'b', state: null, browser: NO_PAGES });
    expect(store.selected()).toEqual({ projectKey: 'k1' });
    expect(lines).toEqual([
      '[panels] chat a: dropping a browser page with a malformed address',
      '[panels] chat a: dropping a browser page with a malformed address',
      '[panels] chat a: dropping a browser page with a malformed address',
      '[panels] dropping a chat with a malformed panel id',
      '[panels] chat b: dropping malformed browser pages',
      '[panels] chat b: dropping a malformed webview state',
      '[panels] dropping a malformed chat',
      '[panels] ignoring a malformed selected session id',
      '[panels] ignoring a selected chat that is not saved',
    ]);
  });

  it('ignores a file of an unknown schema and one whose selection has no project', () => {
    writeFile({ version: 3, chats: [] });
    expect(new PanelStateStore(dir, log).list()).toEqual([]);
    writeFile({ version: 2, selected: { sessionId: 's' }, chats: [] });
    expect(new PanelStateStore(dir, log).selected()).toBeUndefined();
    expect(lines).toEqual([`[panels] ignoring ${PANEL_STATE_FILE}: unknown schema`, '[panels] ignoring a malformed selection']);
  });

  it('reads a __proto__ key as data, never as the prototype', () => {
    fs.writeFileSync(path.join(dir, PANEL_STATE_FILE), '{"version":2,"chats":[{"panelId":"a","state":null,"__proto__":{"pages":["https://evil.example/"]}}]}');
    expect(new PanelStateStore(dir, log).get('a')?.browser).toEqual(NO_PAGES);
  });
});

describe('PanelStateStore across a quit or a window close', () => {
  it('keeps the chats and the selection from before the teardown while sealed, and writes again once unsealed', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { sessionId: 's1' } });
    store.select({ projectKey: 'k1', panelId: 'a', sessionId: 's1' });
    await store.flush();
    const before = fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8');

    store.seal();
    store.set({ panelId: 'new', state: null });
    store.setPages('a', { pages: ['https://a.example/'], activePage: 0 });
    store.select({ projectKey: 'k2', panelId: 'new' });
    store.delete('a');
    await store.flush();
    expect(store.list().map((chat) => chat.panelId)).toEqual(['a']);
    expect(store.get('a')?.browser).toEqual(NO_PAGES);
    expect(store.selected()).toEqual({ projectKey: 'k1', panelId: 'a', sessionId: 's1' });
    expect(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).toBe(before);

    store.unseal();
    store.select({ projectKey: 'k2', panelId: 'a' });
    expect((await reopened()).selected()).toEqual({ projectKey: 'k2', panelId: 'a' });
  });
});

describe('PanelStateStore parked new chats', () => {
  const SETUP = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: true }, model: 'openai/gpt-5', effort: 'high', thinkingDisabled: true } as const;

  it('keeps a parked chat with its setup, mode and YOLO across a state update and a reopen, and unparking keeps the entry', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1' } });
    store.setSetup('n', { setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    store.park('n', 1_700_000_000_000, 'a1b2c3d4');
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1' } });
    const next = await reopened();
    expect(next.get('n')).toEqual({ panelId: 'n', state: { workspaceFolderKey: 'k1' }, browser: NO_PAGES, parked: true, parkedAt: 1_700_000_000_000, worktreeId: 'a1b2c3d4', setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    next.unpark('n');
    expect(next.get('n')).toEqual({ panelId: 'n', state: { workspaceFolderKey: 'k1' }, browser: NO_PAGES, setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    // YOLO turned off is kept as off, by leaving the key out
    next.setSetup('n', { setup: SETUP, permissionMode: 'plan' });
    expect((await reopened()).get('n')).toEqual({ panelId: 'n', state: { workspaceFolderKey: 'k1' }, browser: NO_PAGES, setup: SETUP, permissionMode: 'plan' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).chats[0]).not.toHaveProperty('dangerouslySkipPermissions');
    next.setSetup('n', {});
    expect((await reopened()).get('n')).toEqual({ panelId: 'n', state: { workspaceFolderKey: 'k1' }, browser: NO_PAGES });
  });

  it('reads an older file with neither field, and parks or sets up no chat it does not hold', async () => {
    writeFile({ version: 2, chats: [{ panelId: 'a', state: null, pages: [] }] });
    const store = new PanelStateStore(dir, log);
    expect(store.get('a')).toEqual({ panelId: 'a', state: null, browser: NO_PAGES });
    store.park('missing', 1);
    store.setSetup('missing', { setup: SETUP, permissionMode: 'plan' });
    expect(store.list().map((chat) => chat.panelId)).toEqual(['a']);
  });

  // a page that has not heard its folder from core yet can post its state between the park and the unload's close
  it('keeps a parked chat\'s folder under a later state that names none, and a loaded chat\'s state as its page posts it', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1' } });
    store.park('n', 5);
    store.set({ panelId: 'n', state: { composerHeight: 6 } });
    store.set({ panelId: 'n', state: null });
    expect((await reopened()).get('n')?.state).toEqual({ workspaceFolderKey: 'k1' });
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k2' } });
    expect(store.get('n')?.state).toEqual({ workspaceFolderKey: 'k2' });
    store.unpark('n');
    store.set({ panelId: 'n', state: { composerHeight: 7 } });
    expect(store.get('n')?.state).toEqual({ composerHeight: 7 });
  });

  it('keeps nothing parked once the chat is deleted', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'n', state: null });
    store.park('n', 5);
    store.delete('n');
    expect((await reopened()).list()).toEqual([]);
  });

  it('drops each malformed setup field, an unknown mode, YOLO inside the setup, a YOLO that is not true and a YOLO with no mode', () => {
    writeFile({ version: 2, chats: [
      { panelId: 'a', state: null, pages: [], parked: true, parkedAt: 'soon', setup: { worktreeOptIn: { startRef: 5 }, model: 'm', effort: 'turbo', thinkingDisabled: true, dangerouslySkipPermissions: true }, permissionMode: 'bypassPermissions' },
      { panelId: 'b', state: null, pages: [], permissionMode: 'plan', dangerouslySkipPermissions: 'yes' },
      { panelId: 'c', state: null, pages: [], permissionMode: 'turbo', dangerouslySkipPermissions: true },
    ] });
    const store = new PanelStateStore(dir, log);
    expect(store.get('a')).toEqual({ panelId: 'a', state: null, browser: NO_PAGES, parked: true, parkedAt: 0, setup: { model: 'm', thinkingDisabled: true } });
    expect(store.get('b')).toEqual({ panelId: 'b', state: null, browser: NO_PAGES, permissionMode: 'plan' });
    expect(store.get('c')).toEqual({ panelId: 'c', state: null, browser: NO_PAGES });
    store.setSetup('b', { dangerouslySkipPermissions: true });
    expect(store.get('b')).toEqual({ panelId: 'b', state: null, browser: NO_PAGES });
  });

  // a stored chat restores from its session, never parked or with a new chat's setup
  it('keeps no new chat fields on a chat whose state names a session, read or set', async () => {
    writeFile({ version: 2, chats: [{ panelId: 'a', state: { sessionId: 's-1' }, pages: [], parked: true, parkedAt: 5, worktreeId: 'a1b2c3d4', setup: { model: 'm' }, permissionMode: 'plan', dangerouslySkipPermissions: true }] });
    const store = new PanelStateStore(dir, log);
    expect(store.get('a')).toEqual({ panelId: 'a', state: { sessionId: 's-1' }, browser: NO_PAGES });
    store.setSetup('a', { setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    store.park('a', 7, 'a1b2c3d4');
    expect(store.get('a')).toEqual({ panelId: 'a', state: { sessionId: 's-1' }, browser: NO_PAGES });
    expect((await reopened()).get('a')).toEqual({ panelId: 'a', state: { sessionId: 's-1' }, browser: NO_PAGES });

    // a new chat's first stored session drops what it kept as a new chat, in memory and on disk
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1' } });
    store.setSetup('n', { setup: SETUP, permissionMode: 'plan', dangerouslySkipPermissions: true });
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1', sessionId: 's-2' } });
    expect(store.get('n')).toEqual({ panelId: 'n', state: { workspaceFolderKey: 'k1', sessionId: 's-2' }, browser: NO_PAGES });
    await reopened();
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).chats.find((chat: { panelId: string }) => chat.panelId === 'n');
    expect(Object.keys(onDisk).filter((key) => ['setup', 'permissionMode', 'dangerouslySkipPermissions'].includes(key))).toEqual([]);
  });

  // LastChats names a local new chat by its saved panel, which a parked chat keeps
  it('keeps a parked chat as its project\'s last chat across a reopen', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'n', state: { workspaceFolderKey: 'k1' } });
    store.park('n', 5);
    store.setLastChats([{ projectKey: 'k1', panelId: 'n' }]);
    expect((await reopened()).lastChats()).toEqual([{ projectKey: 'k1', panelId: 'n' }]);
  });
});

describe('PanelStateStore last chats', () => {
  it('keeps each project\'s last chat across a re-read', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'n', state: null });
    store.setLastChats([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2', panelId: 'n' }]);
    const next = await reopened();
    expect(next.lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2', panelId: 'n' }]);
    expect(lines).toEqual([]);
  });

  // An entry that names no chat records that its project's last viewed chat is gone, which LastChats tells from never viewed.
  it('drops an entry\'s unsaved panelId', async () => {
    writeFile({
      version: 2,
      lastChats: [{ projectKey: 'k1', sessionId: 's1', panelId: 'gone' }, { projectKey: 'k2', panelId: 'gone' }, { projectKey: 'k3', panelId: 'a' }, { projectKey: 'k4' }, { projectKey: 'k1', sessionId: 's9' }, 'junk'],
      chats: [{ panelId: 'a', state: null }],
    });
    const store = new PanelStateStore(dir, log);
    expect(store.lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2' }, { projectKey: 'k3', panelId: 'a' }, { projectKey: 'k4' }]);
    expect(lines).toEqual([
      '[panels] ignoring a last viewed chat that is not saved',
      '[panels] ignoring a last viewed chat that is not saved',
      '[panels] ignoring a malformed last chat',
    ]);
    // a write names only saved chats, and unloading one keeps its entry's session
    store.setLastChats([{ projectKey: 'k1', sessionId: 's1', panelId: 'a' }, { projectKey: 'k2', panelId: 'gone' }, { projectKey: 'k3', panelId: 'a' }]);
    expect(store.lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1', panelId: 'a' }, { projectKey: 'k2' }, { projectKey: 'k3', panelId: 'a' }]);
    store.delete('a');
    expect(store.lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2' }, { projectKey: 'k3' }]);
    expect((await reopened()).lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2' }, { projectKey: 'k3' }]);
  });

  it('a file without lastChats reads as none', async () => {
    writeFile({ version: 2, selected: { projectKey: 'k1', sessionId: 's1' }, chats: [] });
    const store = new PanelStateStore(dir, log);
    expect(store.lastChats()).toEqual([]);
    expect(lines).toEqual([]);
    store.select({ projectKey: 'k2' });
    await settled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8'))).toEqual({ version: 2, selected: { projectKey: 'k2' }, chats: [] });
  });

  it('the entries survive a selection write', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { sessionId: 's1' } });
    store.setLastChats([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2', sessionId: 's2' }]);
    store.select({ projectKey: 'k1', panelId: 'a', sessionId: 's1' });
    store.set({ panelId: 'a', state: { sessionId: 's1', draft: 'x' } });
    await settled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8'))).toEqual({
      version: 2,
      selected: { projectKey: 'k1', panelId: 'a', sessionId: 's1' },
      lastChats: [{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2', sessionId: 's2' }],
      chats: [{ panelId: 'a', state: { sessionId: 's1', draft: 'x' }, pages: [] }],
    });
    // a closing window keeps them as they were
    store.seal();
    store.setLastChats([]);
    expect((await reopened()).lastChats()).toEqual([{ projectKey: 'k1', sessionId: 's1' }, { projectKey: 'k2', sessionId: 's2' }]);
  });
});

describe('PanelStateStore v1 migration', () => {
  it('turns tabs into chats and the selected tab into the selected chat with its project and session', async () => {
    writeFile({
      version: 1,
      panels: [
        { panelId: 'a', kind: 'chat', state: { workspaceFolderKey: 'k1' }, pane: { open: true, maximized: true, pages: ['https://a.example/'], activePage: 0 } },
        { panelId: 'b', kind: 'chat', state: { workspaceFolderKey: 'k2', sessionId: 's2' } },
      ],
      selectedPanelId: 'b',
      paneWidth: 500,
    });
    const store = new PanelStateStore(dir, log);
    expect(store.list()).toEqual([
      { panelId: 'a', state: { workspaceFolderKey: 'k1' }, browser: { pages: ['https://a.example/'], activePage: 0 } },
      { panelId: 'b', state: { workspaceFolderKey: 'k2', sessionId: 's2' }, browser: NO_PAGES },
    ]);
    expect(store.selected()).toEqual({ projectKey: 'k2', panelId: 'b', sessionId: 's2' });
    expect(lines).toEqual([`[panels] migrated ${PANEL_STATE_FILE} from version 1 (2 chats)`]);

    store.set({ panelId: 'a', state: { workspaceFolderKey: 'k1' } });
    await settled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8')).version).toBe(2);
  });

  it('drops a non-chat tab and a malformed pane, and selects nothing for a selected tab with no project', () => {
    writeFile({
      version: 1,
      panels: [
        { panelId: 'old', kind: 'browser', state: { url: 'https://example.com/' } },
        { panelId: 'a', kind: 'chat', state: null, pane: 'nonsense' },
      ],
      selectedPanelId: 'a',
    });
    const store = new PanelStateStore(dir, log);
    expect(store.list()).toEqual([{ panelId: 'a', state: null, browser: NO_PAGES }]);
    expect(store.selected()).toBeUndefined();
    expect(lines.slice(0, 2)).toEqual(['[panels] dropping tab old: not a chat tab', '[panels] chat a: dropping a malformed browser pane']);
  });
});

describe('PanelStateStore batch', () => {
  it('lands the changes a batch makes in one write of panels.json, a chat switch\'s last chat and selection together', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'a', state: { sessionId: 's1' } });
    store.set({ panelId: 'b', state: null });
    await store.flush();
    const rename = fs.promises.rename.bind(fs.promises);
    let writes = 0;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === PANEL_STATE_FILE) writes++;
      return rename(from, to);
    });
    try {
      store.batch(() => {
        store.setLastChats([{ projectKey: 'k1', panelId: 'b' }]);
        store.select({ projectKey: 'k1', panelId: 'b' });
      });
      await store.flush();
      expect(writes).toBe(1);
      expect(JSON.parse(fs.readFileSync(path.join(dir, PANEL_STATE_FILE), 'utf8'))).toMatchObject({ selected: { projectKey: 'k1', panelId: 'b' }, lastChats: [{ projectKey: 'k1', panelId: 'b' }] });
      // a batch that changes nothing writes nothing
      store.batch(() => store.select({ projectKey: 'k1', panelId: 'b' }));
      await store.flush();
      expect(writes).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PanelStateStore.relocate', () => {
  it('re-keys the saved chats, the selection and the last chat of a moved project, once', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'p1', state: { sessionId: 's1', workspaceFolderKey: 'c:\\old' } });
    store.set({ panelId: 'p2', state: { sessionId: 's2', workspaceFolderKey: 'c:\\other' } });
    store.select({ projectKey: 'c:\\old', sessionId: 's1', panelId: 'p1' });
    store.setLastChats([{ projectKey: 'c:\\old', sessionId: 's1' }, { projectKey: 'c:\\other', panelId: 'p2' }]);
    store.relocate('c:\\old', 'd:\\new');
    store.relocate('c:\\old', 'd:\\new');
    await store.flush();
    const reread = new PanelStateStore(dir, log);
    expect(reread.get('p1')?.state).toEqual({ sessionId: 's1', workspaceFolderKey: 'd:\\new' });
    expect(reread.get('p2')?.state).toEqual({ sessionId: 's2', workspaceFolderKey: 'c:\\other' });
    expect(reread.selected()).toEqual({ projectKey: 'd:\\new', sessionId: 's1', panelId: 'p1' });
    expect(reread.lastChats()).toEqual([{ projectKey: 'd:\\new', sessionId: 's1' }, { projectKey: 'c:\\other', panelId: 'p2' }]);
  });

  it('merging into a listed project keeps the target\'s last chat and moves the old chats\' saved entries into it', async () => {
    const store = new PanelStateStore(dir, log);
    store.set({ panelId: 'old', state: { sessionId: 's1', workspaceFolderKey: 'c:\\old' } });
    store.set({ panelId: 'target', state: { sessionId: 's2', workspaceFolderKey: 'd:\\target' } });
    store.setLastChats([{ projectKey: 'c:\\old', sessionId: 's1' }, { projectKey: 'd:\\target', sessionId: 's2' }]);
    store.relocate('c:\\old', 'd:\\target');
    await store.flush();
    const reread = new PanelStateStore(dir, log);
    expect(reread.list().map((chat) => chat.state)).toEqual([{ sessionId: 's1', workspaceFolderKey: 'd:\\target' }, { sessionId: 's2', workspaceFolderKey: 'd:\\target' }]);
    expect(reread.lastChats()).toEqual([{ projectKey: 'd:\\target', sessionId: 's2' }]);
  });
});
