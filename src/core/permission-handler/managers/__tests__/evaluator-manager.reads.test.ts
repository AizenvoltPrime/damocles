import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// `paths.ts` resolves `homedir()` at import time, so these must exist before any import runs.
const { tmpRoot, fakeHome, fakeWorkspace } = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require('fs') as typeof import('fs');
  const nodeOs = require('os') as typeof import('os');
  const nodePath = require('path') as typeof import('path');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = nodeFs.realpathSync.native(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'dam-evaluator-reads-')));
  return { tmpRoot: root, fakeHome: nodePath.join(root, 'home'), fakeWorkspace: nodePath.join(root, 'workspace') };
});

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => fakeHome };
});

/** While `recording`, every path a synchronous file system call is given. */
const syncReads = vi.hoisted(() => ({ recording: false, paths: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const recorded = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    if (syncReads.recording) syncReads.paths.push(String(args[0]));
    return read(...args);
  }) as F;
  return {
    ...actual,
    realpathSync: Object.assign(recorded(actual.realpathSync), { native: recorded(actual.realpathSync.native) }),
    lstatSync: recorded(actual.lstatSync),
    statSync: recorded(actual.statSync),
    readlinkSync: recorded(actual.readlinkSync),
    existsSync: recorded(actual.existsSync),
    readdirSync: recorded(actual.readdirSync),
    readFileSync: recorded(actual.readFileSync),
  };
});

import { createFakePlatform } from '../../../../__mocks__/fake-platform';
import { EvaluatorManager } from '../evaluator-manager';
import { PermissionState } from '../../state';

const evaluators: EvaluatorManager[] = [];
afterEach(() => {
  while (evaluators.length) evaluators.pop()!.dispose();
});
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

const evaluator = (): EvaluatorManager => {
  const state = new PermissionState();
  state.cwd = fakeWorkspace;
  const built = new EvaluatorManager(state, createFakePlatform());
  evaluators.push(built);
  return built;
};

/** The synchronous file system calls `match` makes. */
async function syncCallsOf<T>(match: () => Promise<T>): Promise<{ result: T; paths: string[] }> {
  syncReads.paths.length = 0;
  syncReads.recording = true;
  try {
    return { result: await match(), paths: [...syncReads.paths] };
  } finally {
    syncReads.recording = false;
  }
}

describe('a rule match reads its paths off the core thread', () => {
  it('matches a Read, through a link and pi\'s other names, and a search of the linked folder with no synchronous file system call', async () => {
    fs.mkdirSync(path.join(fakeHome, '.damocles'), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.damocles', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(secret/**)'] } }));
    fs.mkdirSync(path.join(fakeWorkspace, 'secret'), { recursive: true });
    fs.mkdirSync(path.join(fakeWorkspace, 'src'), { recursive: true });
    // pi's Read opens `it’s.txt` when asked for `it's.txt` (`resolveReadPath`)
    fs.writeFileSync(path.join(fakeWorkspace, 'secret', 'it\u2019s.txt'), 'x');
    fs.writeFileSync(path.join(fakeWorkspace, 'src', 'b.ts'), 'x');
    fs.symlinkSync(path.join(fakeWorkspace, 'secret'), path.join(fakeWorkspace, 'pub'), 'junction');
    const rules = evaluator();

    const linked = await syncCallsOf(() => rules.matchRule('Read', { file_path: "pub/it's.txt" }, fakeWorkspace));
    expect(linked).toEqual({ result: 'deny', paths: [] });
    const plain = await syncCallsOf(() => rules.matchRule('Read', { file_path: 'src/b.ts' }, fakeWorkspace));
    expect(plain).toEqual({ result: null, paths: [] });
    const searched = await syncCallsOf(() => rules.matchRule('Grep', { pattern: 'x', path: 'pub' }, fakeWorkspace));
    expect(searched).toEqual({ result: 'deny', paths: [] });
  });
});
