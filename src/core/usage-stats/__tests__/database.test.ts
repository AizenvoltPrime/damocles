import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { once } from 'events';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'worker_threads';
import { isIndexAhead, openUsageDatabase } from '../database';

const readOnlyOpen = vi.hoisted(() => ({ failWith: null as Error | null }));
vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>();
  class FailableDatabaseSync extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      if (args[1]?.readOnly && readOnlyOpen.failWith) throw readOnlyOpen.failWith;
      super(...args);
    }
  }
  return { ...actual, DatabaseSync: FailableDatabaseSync };
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempDbPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-db-'));
  roots.push(root);
  return path.join(root, 'nested', 'usage.db');
}

describe('openUsageDatabase', () => {
  it('creates the index in WAL mode at the latest schema', () => {
    const dbPath = tempDbPath();
    const db = openUsageDatabase(dbPath, () => {});
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
    expect(db.prepare('PRAGMA secure_delete').get()).toEqual({ secure_delete: 1 });
    db.close();
  });

  it('keeps existing rows when reopened', () => {
    const dbPath = tempDbPath();
    const first = openUsageDatabase(dbPath, () => {});
    first.prepare("INSERT INTO meta (key, value) VALUES ('indexed_at_ms', '7')").run();
    first.close();
    const second = openUsageDatabase(dbPath, () => {});
    expect(second.prepare('SELECT value FROM meta').get()).toEqual({ value: '7' });
    second.close();
  });

  it('migrates a v3 index to v4, keeping its rows with no image output', () => {
    const dbPath = tempDbPath();
    const v4 = openUsageDatabase(dbPath, () => {});
    v4.exec('ALTER TABLE entries DROP COLUMN image_output');
    v4.exec('PRAGMA user_version = 3');
    v4.prepare(`INSERT INTO entries (entry_key, ts_ms, session_started_ms, project_key, origin, kind, input, output, cache_read, cache_write,
      cache_write_1h, reasoning, cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, file_id)
      VALUES ('e1', 1, 0, 'p', 'main', 'assistant', 10, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 1)`).run();
    v4.close();
    const db = openUsageDatabase(dbPath, () => {});
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 4 });
    expect(db.prepare('SELECT entry_key, output, image_output FROM entries').all()).toEqual([{ entry_key: 'e1', output: 20, image_output: 0 }]);
    db.close();
  });

  it('has every file read again from byte 0 after the v4 migration, so lines an older build indexed get their image output', () => {
    const dbPath = tempDbPath();
    const v4 = openUsageDatabase(dbPath, () => {});
    v4.exec('ALTER TABLE entries DROP COLUMN image_output');
    v4.exec('PRAGMA user_version = 3');
    v4.prepare("INSERT INTO files (path, kind, size, mtime_ms, byte_offset, tail_hash) VALUES ('/s/a.jsonl', 'main', 900, 5, 900, 'abc')").run();
    v4.close();
    const db = openUsageDatabase(dbPath, () => {});
    expect(db.prepare('SELECT size, mtime_ms, byte_offset, tail_hash FROM files').all()).toEqual([{ size: -1, mtime_ms: 5, byte_offset: 0, tail_hash: null }]);
    db.close();
  });

  it('moves a corrupt file aside, logs the loss, keeps only the newest aside copy and opens a fresh index', () => {
    const dbPath = tempDbPath();
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['usage.db.corrupt-1', 'usage.db.corrupt-1-wal', 'usage.db.corrupt-2']) fs.writeFileSync(path.join(dir, name), 'old titles');
    fs.writeFileSync(dbPath, 'this is not a sqlite database, just some bytes that fill the header page'.repeat(20));
    const logs: string[] = [];
    const db = openUsageDatabase(dbPath, (m) => logs.push(m));
    expect(db.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
    db.close();
    const aside = fs.readdirSync(dir).filter((name) => name.startsWith('usage.db.corrupt-'));
    expect(aside).toHaveLength(1);
    expect(aside[0]).toMatch(/^usage\.db\.corrupt-\d{13}$/);
    expect(logs.join('\n')).toMatch(/corrupt.*deleted is lost/s);
  });

  it.runIf(process.platform === 'win32')('says the corrupt index is in use when another window holds it open', () => {
    const dbPath = tempDbPath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, 'this is not a sqlite database, just some bytes that fill the header page'.repeat(20));
    // Another window's worker: SQLite on Windows opens without FILE_SHARE_DELETE, which blocks the rename.
    const holder = new DatabaseSync(dbPath);
    try {
      const logs: string[] = [];
      expect(() => openUsageDatabase(dbPath, (m) => logs.push(m))).toThrow(/corrupt, and another VS Code window has it open/);
      expect(logs.join('\n')).toMatch(/is corrupt/);
    } finally {
      holder.close();
    }
  });

  it('opens a newer schema read only instead of rebuilding or writing it', () => {
    const dbPath = tempDbPath();
    const db = openUsageDatabase(dbPath, () => {});
    db.exec('PRAGMA user_version = 99');
    db.close();
    const logs: string[] = [];
    const reopened = openUsageDatabase(dbPath, (m) => logs.push(m));
    expect(reopened.prepare('PRAGMA user_version').get()).toEqual({ user_version: 99 });
    expect(isIndexAhead(reopened)).toBe(true);
    expect(() => reopened.exec("INSERT INTO meta (key, value) VALUES ('probe', 'x')")).toThrow(/readonly/i);
    reopened.close();
    expect(logs.join('\n')).toMatch(/newer.*read only/);
  });

  it('surfaces the error of a failed read-only open of a newer schema', () => {
    const dbPath = tempDbPath();
    const db = openUsageDatabase(dbPath, () => {});
    db.exec('PRAGMA user_version = 99');
    db.close();
    readOnlyOpen.failWith = new Error('unable to open database file');
    try {
      expect(() => openUsageDatabase(dbPath, () => {})).toThrow('unable to open database file');
    } finally {
      readOnlyOpen.failWith = null;
    }
  });

  it('skips a migration that another connection committed while this one waited for the write lock', async () => {
    const reference = openUsageDatabase(tempDbPath(), () => {});
    const schema = (reference.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid').all() as Array<{ sql: string }>)
      .map((r) => `${r.sql};`).join('\n');
    const { user_version: version } = reference.prepare('PRAGMA user_version').get() as { user_version: number };
    reference.close();

    const dbPath = tempDbPath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const signal = new Int32Array(new SharedArrayBuffer(4));
    // A second window: it migrates under the write lock, signals, then holds the lock briefly before committing.
    const other = new Worker(`
      const { workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const signal = new Int32Array(workerData.signal);
      const db = new DatabaseSync(workerData.dbPath);
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('BEGIN IMMEDIATE');
      db.exec(workerData.schema);
      db.exec('PRAGMA user_version = ' + workerData.version);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      Atomics.wait(signal, 0, 1, 300);
      db.exec('COMMIT');
      db.close();
    `, { eval: true, workerData: { dbPath, schema, version, signal: signal.buffer } });
    const exited = once(other, 'exit');
    expect(Atomics.wait(signal, 0, 0, 10_000)).not.toBe('timed-out');

    // Reads v0 from the committed snapshot, then waits in the busy handler until the other connection commits.
    const db = openUsageDatabase(dbPath, () => {});
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: version });
    expect(db.prepare('SELECT count(*) AS n FROM entries').get()).toEqual({ n: 0 });
    db.close();
    await exited;
  });
});
