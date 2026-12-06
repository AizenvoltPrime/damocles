import { fork, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { contentStore } from '../../page-folders/content-store';
import { artifactFolderOf } from '../artifact-paths';
import { manifestOf, recordArtifactVersion, type ArtifactManifest } from '../artifact-versions';

const CHAT = '0190a0b1-0000-7000-8000-000000000601';
const ID = `${CHAT}.shared`;
const FOLDER = artifactFolderOf(ID);

let workDir: string;
let childBundle: string;

beforeAll(async () => {
  workDir = fs.mkdtempSync(path.join(tmpdir(), 'artifact-versions-cross-process-'));
  childBundle = path.join(workDir, 'artifact-versions-child.cjs');
  // The child runs the real store in a plain node process, so it is bundled rather than loaded through Vitest.
  await build({
    entryPoints: [path.join(__dirname, 'fixtures', 'artifact-versions-child.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: childBundle,
    external: ['koffi'],
    logLevel: 'silent',
  });
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(FOLDER, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>Shared</title>');
});

interface ChildRun {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly exited: Promise<{ code: number | null; stderr: string }>;
  readonly result: () => unknown;
}

function start(mode: string, count: number, tag: string): ChildRun {
  const resultFile = path.join(workDir, `${tag}.json`);
  // The child inherits this process's environment, so it resolves the same hermetic home.
  const child = fork(childBundle, [mode, ID, String(count), resultFile, tag], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.once('message', () => resolve());
    child.once('error', reject);
  });
  const exited = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.once('exit', (code) => resolve({ code, stderr }));
  });
  return { child, ready, exited, result: () => JSON.parse(fs.readFileSync(resultFile, 'utf8')) as unknown };
}

async function together(runs: readonly ChildRun[]): Promise<void> {
  await Promise.all(runs.map((run) => run.ready));
  for (const run of runs) run.child.send('go');
  const exits = await Promise.all(runs.map((run) => run.exited));
  for (const exit of exits) expect(exit, exit.stderr).toMatchObject({ code: 0 });
}

function manifests(): ArtifactManifest[] {
  return fs.readdirSync(path.join(FOLDER, 'versions')).flatMap((name) => {
    const match = /^v(\d+)\.json$/.exec(name);
    if (!match) return [];
    const manifest = manifestOf(JSON.parse(fs.readFileSync(path.join(FOLDER, 'versions', name), 'utf8')), Number(match[1]));
    if (!manifest) throw new Error(`${name} does not parse`);
    return [manifest];
  }).sort((a, b) => a.version - b.version);
}

describe('artifact versions across processes', { timeout: 120_000 }, () => {
  it('gives two processes recording at once distinct numbers that only go up', async () => {
    const runs = [start('record', 12, 'a'), start('record', 12, 'b')];
    await together(runs);
    const [a, b] = runs.map((run) => run.result() as number[]);
    for (const own of [a!, b!]) expect(own).toEqual([...own].sort((x, y) => x - y));
    expect(new Set([...a!, ...b!]).size).toBe(a!.length + b!.length);
    expect(manifests().map((manifest) => manifest.version)).toEqual([...a!, ...b!].sort((x, y) => x - y));
    expect(manifests().map((manifest) => manifest.version)).toEqual(Array.from({ length: a!.length + b!.length }, (_, at) => at + 1));
  });

  it('restores while another process writes saved state: state.json keeps every key and the unrecorded change is kept', async () => {
    await recordArtifactVersion(ID, { chatId: CHAT, chatTitle: 't' }, 'agent');
    fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>Two</title>');
    await recordArtifactVersion(ID, { chatId: CHAT, chatTitle: 't' }, 'agent');
    fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>Unrecorded</title>');
    const runs = [start('state', 40, 'state'), start('restore', 1, 'restore')];
    await together(runs);
    expect(runs[1]!.result()).toEqual({ version: 4, unrecorded: 3 });
    const state = JSON.parse(fs.readFileSync(path.join(FOLDER, 'state.json'), 'utf8')) as Record<string, number>;
    expect(Object.keys(state)).toHaveLength(40);
    expect(fs.readFileSync(path.join(FOLDER, 'index.html'), 'utf8')).toBe('<title>Shared</title>');
    const unrecorded = manifests().find((manifest) => manifest.source === 'unrecorded')!;
    const index = unrecorded.files.find((file) => file.path === 'index.html')!;
    expect((await contentStore(path.join(FOLDER, 'versions', 'objects')).read(index.sha256, 1000))!.toString()).toBe('<title>Unrecorded</title>');
  });

  it('keeps every object a remaining manifest names while one process prunes as another records', async () => {
    const runs = [start('record', 20, 'rec'), start('prune', 30, 'prune')];
    await together(runs);
    const remaining = manifests();
    expect(remaining.length).toBeGreaterThan(0);
    expect((runs[1]!.result() as ({ deleted: number } | 'missing')[]).some((result) => result !== 'missing' && result.deleted > 0)).toBe(true);
    const store = contentStore(path.join(FOLDER, 'versions', 'objects'));
    for (const manifest of remaining) {
      for (const file of manifest.files) expect(await store.read(file.sha256, file.bytes), `${file.path} of v${manifest.version}`).toHaveLength(file.bytes);
    }
  });
});
