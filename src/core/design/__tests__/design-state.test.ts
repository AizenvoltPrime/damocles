import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commitDesignVersion,
  DESIGN_MOVED_FINISH,
  DESIGN_SUPERSEDED_FINISH,
  probeDesignVersion,
  claimDesignLink,
  createForkDesignLink,
  readBriefRecords,
  readDesignLink,
  takeOverDesignLink,
  writeBriefToCurrentChat,
  readLatestVersion,
  updateDesignLink,
  writeBriefRecord,
  type DesignVersionProbe,
  type DesignVersionRecord,
} from '../design-state';
import { sha256Of } from '../../page-folders/content-store';
import { stampDesignVersion } from './design-harness';

type NewProbe = Extract<DesignVersionProbe, { kind: 'new' }>;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function stateDir(): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'design-state-')), 'contacts-abcd1234.design');
  dirs.push(path.dirname(dir));
  return dir;
}

const record = (version: number, contentHash: string, renderHashes: Record<string, string> | null = { 'screens/S1.html': 'render-hash' }): DesignVersionRecord => ({
  schemaVersion: 1,
  version,
  designId: 'contacts-abcd1234.design',
  title: 'Contacts',
  sessionId: 'design-1',
  toolCallId: `call-${version}`,
  contentHash,
  decisions: [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }],
  screens: ['S1'],
  ...(renderHashes ? { renderHashes } : {}),
  check: { errors: 0, warnings: [] },
  journeys: [],
  summary: 'The list.',
  changedSinceLast: [],
  finishedAt: '2026-01-01T00:00:00.000Z',
});

const CHAT = { sessionId: 'design-1', stillCurrent: () => true };

describe('the design state folder', () => {
  it('reuses the latest version when neither the content nor the decisions changed (PD-24)', async () => {
    const dir = stateDir();
    const decisions = [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }];
    const first = await stampDesignVersion(dir, CHAT, 'hash-a', decisions, (v) => record(v, 'hash-a'));
    const again = await stampDesignVersion(dir, CHAT, 'hash-a', decisions, (v) => record(v, 'hash-a'));
    expect([first.record.version, first.reused, again.record.version, again.reused]).toEqual([1, false, 1, true]);
    const changed = await stampDesignVersion(dir, CHAT, 'hash-b', decisions, (v, previous) => ({ ...record(v, 'hash-b'), changedSinceLast: previous ? ['S1 changed'] : [] }));
    expect([changed.record.version, changed.reused, changed.record.changedSinceLast]).toEqual([2, false, ['S1 changed']]);
    const newDecision = await stampDesignVersion(dir, CHAT, 'hash-b', [...decisions, { id: 'D2', title: 'Density', chosen: 'Compact' }], (v) => record(v, 'hash-b'));
    expect(newDecision.record.version).toBe(3);
    expect((await readLatestVersion(dir))?.version).toBe(3);
  });

  it('keeps an unchanged version whose render hashes are of an earlier scheme, or absent, and stamps a new one after a change', async () => {
    const dir = stateDir();
    const decisions = [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }];
    for (const [earlier, content] of [[{ 'screens/S1.html': 'old-scheme' }, 'hash-a'], [null, 'hash-b']] as const) {
      await stampDesignVersion(dir, CHAT, content, decisions, (v) => record(v, content, earlier));
      // DesignParity judges such a record by its content hash, so an unchanged design asks no new approval
      const again = await stampDesignVersion(dir, CHAT, content, decisions, (v) => record(v, content, { 'screens/S1.html': 'r2:new' }));
      expect([again.reused, again.record.renderHashes]).toEqual([true, earlier ?? undefined]);
    }
    const changed = await stampDesignVersion(dir, CHAT, 'hash-c', decisions, (v) => record(v, 'hash-c', { 'screens/S1.html': 'r2:new' }));
    expect([changed.reused, changed.record.renderHashes]).toEqual([false, { 'screens/S1.html': 'r2:new' }]);
  });

  it('never hands two finishes one number under contention, and numbers each new version after the latest', async () => {
    const dir = stateDir();
    const probes = await Promise.all(Array.from({ length: 8 }, (_, i) => probeDesignVersion(dir, CHAT, `hash-${i}`, [])));
    const commits = await Promise.allSettled(probes.map((probe, i) => commitDesignVersion(dir, CHAT, probe as NewProbe, async () => ({ contentHash: `hash-${i}`, files: {} }), (v) => record(v, `hash-${i}`))));
    expect(commits.filter((c) => c.status === 'fulfilled').map((c) => c.value.version)).toEqual([1]);
    expect(commits.filter((c) => c.status === 'rejected').map((c) => String(c.reason))).toEqual(Array.from({ length: 7 }, () => `Error: ${DESIGN_MOVED_FINISH}`));
    for (let i = 2; i <= 4; i++) await stampDesignVersion(dir, CHAT, `next-${i}`, [], (v) => record(v, `next-${i}`));
    expect(fs.readdirSync(path.join(dir, 'versions')).sort()).toEqual(['v1.json', 'v2.json', 'v3.json', 'v4.json']);
  });

  it('probes without writing, and a commit refuses, writing nothing, when the folder or the versions moved since the probe', async () => {
    const dir = stateDir();
    const decisions = [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }];
    const probe = await probeDesignVersion(dir, CHAT, 'hash-a', decisions);
    expect(probe).toEqual({ kind: 'new', previous: undefined, contentHash: 'hash-a' });
    expect(fs.existsSync(path.join(dir, 'versions'))).toBe(false);
    await expect(commitDesignVersion(dir, CHAT, probe as NewProbe, async () => ({ contentHash: 'hash-edited', files: {} }), (v) => record(v, 'hash-a'))).rejects.toThrow(DESIGN_MOVED_FINISH);
    expect(fs.existsSync(path.join(dir, 'versions'))).toBe(false);
    await stampDesignVersion(dir, CHAT, 'hash-other', decisions, (v) => record(v, 'hash-other'));
    await expect(commitDesignVersion(dir, CHAT, probe as NewProbe, async () => ({ contentHash: 'hash-a', files: {} }), (v) => record(v, 'hash-a'))).rejects.toThrow(DESIGN_MOVED_FINISH);
    expect(fs.readdirSync(path.join(dir, 'versions'))).toEqual(['v1.json']);
    const next = await probeDesignVersion(dir, CHAT, 'hash-a', decisions);
    expect(next).toMatchObject({ kind: 'new', previous: { version: 1, contentHash: 'hash-other' } });
    expect((await commitDesignVersion(dir, CHAT, next as NewProbe, async () => ({ contentHash: 'hash-a', files: {} }), (v, previous) => ({ ...record(v, 'hash-a'), changedSinceLast: previous ? [`after v${previous.version}`] : [] }))))
      .toMatchObject({ version: 2, changedSinceLast: ['after v1'] });
  });

  it('stores the version\'s files before its record names them, and refuses a folder that changed since the probe', async () => {
    const dir = stateDir();
    const probe = await probeDesignVersion(dir, CHAT, 'hash-a', []) as NewProbe;
    const stored = await commitDesignVersion(dir, CHAT, probe, async (store) => ({ contentHash: 'hash-a', files: { 'screens/S1.html': { sha256: await store.put(Buffer.from('<p>1</p>')), bytes: 8 } } }), (v) => record(v, 'hash-a'));
    expect(stored.files).toEqual({ 'screens/S1.html': { sha256: sha256Of(Buffer.from('<p>1</p>')), bytes: 8 } });
    expect((await readLatestVersion(dir))?.files).toEqual(stored.files);
    expect(fs.readdirSync(path.join(dir, 'versions', 'objects'))).toEqual([sha256Of(Buffer.from('<p>1</p>'))]);
    const next = await probeDesignVersion(dir, CHAT, 'hash-b', []) as NewProbe;
    await expect(commitDesignVersion(dir, CHAT, next, async () => ({ contentHash: 'hash-edited', files: {} }), (v) => record(v, 'hash-b'))).rejects.toThrow(DESIGN_MOVED_FINISH);
    expect(fs.readdirSync(path.join(dir, 'versions')).sort()).toEqual(['objects', 'v1.json']);
  });

  it('removes the objects a refused commit stored, keeping every version\'s, and every object while a record does not read', async () => {
    const dir = stateDir();
    const objects = path.join(dir, 'versions', 'objects');
    const kept = Buffer.from('<p>1</p>');
    const orphan = Buffer.from('<p>2</p>');
    const storing = (contentHash: string, then: () => void = () => undefined) => async (store: Parameters<Parameters<typeof commitDesignVersion>[3]>[0]) => {
      const sha256 = await store.put(orphan);
      then();
      return { contentHash, files: { 'screens/S1.html': { sha256, bytes: orphan.length } } };
    };
    const first = await probeDesignVersion(dir, CHAT, 'hash-a', []) as NewProbe;
    await commitDesignVersion(dir, CHAT, first, async (store) => ({ contentHash: 'hash-a', files: { 'screens/S1.html': { sha256: await store.put(kept), bytes: kept.length } } }), (v) => record(v, 'hash-a'));
    const moved = await probeDesignVersion(dir, CHAT, 'hash-b', []) as NewProbe;
    await expect(commitDesignVersion(dir, CHAT, moved, storing('hash-edited'), (v) => record(v, 'hash-b'))).rejects.toThrow(DESIGN_MOVED_FINISH);
    expect(fs.readdirSync(objects)).toEqual([sha256Of(kept)]);
    let current = true;
    const handingOver = { sessionId: CHAT.sessionId, stillCurrent: () => current };
    const superseded = await probeDesignVersion(dir, handingOver, 'hash-b', []) as NewProbe;
    await expect(commitDesignVersion(dir, handingOver, superseded, storing('hash-b', () => { current = false; }), (v) => record(v, 'hash-b'))).rejects.toThrow(DESIGN_SUPERSEDED_FINISH);
    expect(fs.readdirSync(objects)).toEqual([sha256Of(kept)]);
    await stampDesignVersion(dir, CHAT, 'hash-c', [], (v) => record(v, 'hash-c'));
    fs.writeFileSync(path.join(dir, 'versions', 'v1.json'), '{');
    const unreadable = await probeDesignVersion(dir, CHAT, 'hash-d', []) as NewProbe;
    await expect(commitDesignVersion(dir, CHAT, unreadable, storing('hash-edited'), (v) => record(v, 'hash-d'))).rejects.toThrow(DESIGN_MOVED_FINISH);
    expect(fs.readdirSync(objects).sort()).toEqual([sha256Of(kept), sha256Of(orphan)].sort());
  });

  it('reads a record written before version files had them, and none whose files are not hashes and sizes', async () => {
    const dir = stateDir();
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'versions', 'v1.json'), JSON.stringify(record(1, 'hash-a')));
    expect((await readLatestVersion(dir))?.files).toBeUndefined();
    const sha256 = sha256Of(Buffer.from('x'));
    for (const file of ['not-a-hash', sha256, { sha256: 'not-a-hash', bytes: 1 }, { sha256 }, { sha256, bytes: -1 }, { sha256, bytes: 1.5 }, { sha256, bytes: 17 * 1024 * 1024 }]) {
      fs.writeFileSync(path.join(dir, 'versions', 'v2.json'), JSON.stringify({ ...record(2, 'hash-b'), files: { 'design.md': file } }));
      await expect(readLatestVersion(dir), JSON.stringify(file)).rejects.toThrow(/not a design version record/);
    }
    fs.writeFileSync(path.join(dir, 'versions', 'v2.json'), JSON.stringify({ ...record(2, 'hash-b'), files: { 'design.md': { sha256, bytes: 1 } } }));
    expect((await readLatestVersion(dir))?.files).toEqual({ 'design.md': { sha256, bytes: 1 } });
  });

  it('keeps an import\'s imported field when a design chat claims the link, and reads no link whose imported field is malformed', async () => {
    const dir = stateDir();
    const imported = { file: 'dashboard-v4.damocles-design', originalDesignId: '0123456789abcdef0123456789abcdef' };
    await updateDesignLink(dir, () => ({ schemaVersion: 1, designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1', designSessionId: null, superseded: [], imported }));
    const link = await claimDesignLink(dir, 'design-1', { designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1' });
    expect([link.designSessionId, link.imported]).toEqual(['design-1', imported]);
    expect((await readDesignLink(dir))?.imported).toEqual(imported);
    fs.writeFileSync(path.join(dir, 'link.json'), JSON.stringify({ ...link, imported: { file: 1 } }));
    await expect(readDesignLink(dir)).rejects.toThrow(/not a design link/);
  });

  it('lets a new design chat claim the link, superseding the old one and taking the unclaimed briefs', async () => {
    const dir = stateDir();
    await updateDesignLink(dir, () => ({ schemaVersion: 1, designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1', designSessionId: 'old-chat', superseded: [] }));
    const forOld = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: 'old-chat', text: 'first', reopened: false });
    const pending = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: null, text: 'second', reopened: false, context: { kind: 'takeover' } });
    const link = await claimDesignLink(dir, 'new-chat', { designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1' });
    expect([link.designSessionId, link.superseded]).toEqual(['new-chat', ['old-chat']]);
    expect(await readDesignLink(dir)).toEqual(link);
    const briefs = await readBriefRecords(dir);
    expect(briefs.map((b) => [b.briefId, b.designSessionId])).toEqual([[forOld.briefId, 'old-chat'], [pending.briefId, 'new-chat']]);
    expect(briefs[1]?.context).toEqual({ kind: 'takeover' });
  });

  it('reads briefs in write order when they share a timestamp', async () => {
    const dir = stateDir();
    await updateDesignLink(dir, () => ({ schemaVersion: 1, designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1', designSessionId: 'design-1', superseded: [] }));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-07T20:00:00.000Z') });
    try {
      const written = [];
      for (const text of ['one', 'two', 'three', 'four', 'five']) {
        written.push(await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: 'design-1', text, reopened: false }));
      }
      written.push((await writeBriefToCurrentChat(dir, { parentSessionId: 'parent-1', text: 'six', reopened: true }))!);
      expect((await readBriefRecords(dir)).map((b) => b.briefId)).toEqual(written.map((b) => b.briefId));
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips a brief file that is not JSON, so the other briefs still read and the link can still be claimed', async () => {
    const dir = stateDir();
    const good = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: null, text: 'first', reopened: false });
    fs.writeFileSync(path.join(dir, 'briefs', 'b-broken.json'), '{"schemaVersion":1,');
    expect((await readBriefRecords(dir)).map((b) => b.briefId)).toEqual([good.briefId]);
    const link = await claimDesignLink(dir, 'new-chat', { designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1' });
    expect(link.designSessionId).toBe('new-chat');
    expect((await readBriefRecords(dir)).map((b) => b.designSessionId)).toEqual(['new-chat']);
  });

  it('gives a chat link.json no longer names, or one handing over, neither a new version nor the latest again (PD-36)', async () => {
    const dir = stateDir();
    const decisions = [{ id: 'D1', title: 'Fidelity', chosen: 'Static mockup' }];
    await stampDesignVersion(dir, CHAT, 'hash-a', decisions, (v) => record(v, 'hash-a'));
    await expect(probeDesignVersion(dir, { sessionId: 'design-1', stillCurrent: () => false }, 'hash-a', decisions)).rejects.toThrow(/continues in another design chat/);
    // A takeover while the approval was open: the probe passed, the commit refuses.
    let current = true;
    const handingOver = { sessionId: 'design-1', stillCurrent: () => current };
    const probe = await probeDesignVersion(dir, handingOver, 'hash-b', decisions);
    current = false;
    await expect(commitDesignVersion(dir, handingOver, probe as NewProbe, async () => ({ contentHash: 'hash-b', files: {} }), (v) => record(v, 'hash-b'))).rejects.toThrow(/continues in another design chat/);
    const beforeTakeover = await probeDesignVersion(dir, CHAT, 'hash-b', decisions);
    await updateDesignLink(dir, () => ({ schemaVersion: 1, designId: 'contacts-abcd1234.design', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1', designSessionId: 'design-2', superseded: ['design-1'] }));
    await expect(probeDesignVersion(dir, CHAT, 'hash-a', decisions)).rejects.toThrow(/continues in another design chat/);
    await expect(commitDesignVersion(dir, CHAT, beforeTakeover as NewProbe, async () => ({ contentHash: 'hash-b', files: {} }), (v) => record(v, 'hash-b'))).rejects.toThrow(/continues in another design chat/);
    expect((await readLatestVersion(dir))?.version).toBe(1);
  });

  it('refuses a link.json that does not parse rather than overwriting it', async () => {
    const dir = stateDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'link.json'), '{"schemaVersion":1}');
    await expect(readDesignLink(dir)).rejects.toThrow(/not a design link/);
    await expect(updateDesignLink(dir, (current) => current!)).rejects.toThrow(/not a design link/);
  });

  it('reads neither a link nor a version record whose design id names no <chat id>.<name> folder', async () => {
    const dir = stateDir();
    fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'link.json'), JSON.stringify({ schemaVersion: 1, designId: 'contacts-abcd1234', folder: '/f', title: 'Contacts', parentSessionId: 'parent-1', designSessionId: null, superseded: [] }));
    fs.writeFileSync(path.join(dir, 'versions', 'v1.json'), JSON.stringify({ ...record(1, 'hash'), designId: 'contacts-abcd1234' }));
    await expect(readDesignLink(dir)).rejects.toThrow(/not a design link/);
    await expect(readLatestVersion(dir)).rejects.toThrow(/not a design version record/);
  });
});

describe('rewind takeover and design fork links (PD-36)', () => {
  const linked = (dir: string, designSessionId: string, superseded: string[] = []) =>
    updateDesignLink(dir, () => ({ schemaVersion: 1, designId: 'contacts-abcd1234.design', folder: '/d', title: 'Contacts', parentSessionId: 'parent-1', designSessionId, superseded }));

  it('names the new chat, supersedes the old one, and hands over only the briefs the old branch never delivered', async () => {
    const dir = stateDir();
    await linked(dir, 'old-chat', ['older-chat']);
    const delivered = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: 'old-chat', text: 'delivered before the rewind', reopened: false });
    const pending = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: 'old-chat', text: 'never delivered', reopened: true });
    const elsewhere = await writeBriefRecord(dir, { parentSessionId: 'parent-1', designSessionId: 'older-chat', text: 'an older chat', reopened: false });
    const link = await takeOverDesignLink(dir, 'old-chat', 'new-chat', new Set([delivered.briefId]));
    expect(link).toMatchObject({ designSessionId: 'new-chat', superseded: ['older-chat', 'old-chat'], parentSessionId: 'parent-1', title: 'Contacts' });
    expect(await readDesignLink(dir)).toEqual(link);
    const owner = new Map((await readBriefRecords(dir)).map((b) => [b.briefId, b.designSessionId]));
    expect(owner).toEqual(new Map([[delivered.briefId, 'old-chat'], [pending.briefId, 'new-chat'], [elsewhere.briefId, 'older-chat']]));
  });

  it('refuses a takeover from a chat that no longer holds the link, changing nothing', async () => {
    const dir = stateDir();
    await linked(dir, 'other-chat', ['old-chat']);
    await expect(takeOverDesignLink(dir, 'old-chat', 'new-chat', new Set())).rejects.toThrow(/no longer holds/);
    expect(await readDesignLink(dir)).toMatchObject({ designSessionId: 'other-chat', superseded: ['old-chat'] });
    await expect(takeOverDesignLink(stateDir(), 'old-chat', 'new-chat', new Set())).rejects.toThrow(/no longer holds/);
  });

  it('gives a fork a link with no parent, and never replaces one that exists', async () => {
    const dir = stateDir();
    expect(await createForkDesignLink(dir, 'fork-1', { designId: 'fork-1.design', folder: '/f', title: 'Contacts' })).toEqual({
      schemaVersion: 1, designId: 'fork-1.design', folder: '/f', title: 'Contacts', parentSessionId: null, designSessionId: 'fork-1', superseded: [],
    });
    await expect(createForkDesignLink(dir, 'fork-2', { designId: 'fork-1.design', folder: '/f', title: 'Contacts' })).rejects.toThrow(/already has a link/);
    expect((await readDesignLink(dir))?.designSessionId).toBe('fork-1');
  });

  it('addresses a reopened brief to the chat link.json names under the lock, never one a takeover just superseded', async () => {
    const dir = stateDir();
    expect(await writeBriefToCurrentChat(dir, { parentSessionId: 'parent-1', text: 'none yet', reopened: true })).toBeUndefined();
    await linked(dir, 'old-chat');
    await takeOverDesignLink(dir, 'old-chat', 'new-chat', new Set());
    expect(await writeBriefToCurrentChat(dir, { parentSessionId: 'parent-1', text: 'add paging', reopened: true })).toMatchObject({ designSessionId: 'new-chat', text: 'add paging' });
    expect((await readBriefRecords(dir)).map((b) => b.designSessionId)).toEqual(['new-chat']);
  });
});
