import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { createArtifactMeta, readArtifactMeta } from '../../artifacts/artifact-meta';
import { artifactFolderOf } from '../../artifacts/artifact-paths';
import { artifactWriteBlock } from '../../artifacts/artifact-write-rule';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { folderKey } from '../../workspace-folders/folder-key';
import { runArtifactsStep } from '../steps/artifacts';
import { RELOCATION_STEPS, type RelocationFolder } from '../types';

const OLD = path.join(os.tmpdir(), 'relocate-artifacts', 'old-app');
const NEW = path.join(os.tmpdir(), 'relocate-artifacts', 'new-app');
const ELSEWHERE = path.join(os.tmpdir(), 'relocate-artifacts', 'other');
const project = (folder: string): { key: string; path: string; name: string } => ({ key: folderKey(folder), path: folder, name: path.basename(folder) });
const moved: RelocationFolder[] = [{ kind: 'project', from: OLD, to: NEW }];
const same = (to: string): string => to;
const logged: string[] = [];
const log = (line: string): void => { logged.push(line); };

async function artifact(id: string, folder: string): Promise<string> {
  const dir = artifactFolderOf(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), 'x');
  await createArtifactMeta(dir, { title: id, project: project(folder), chatId: id.split('.')[0]! });
  return dir;
}

const keyOf = async (dir: string): Promise<string | undefined> => {
  const read = await readArtifactMeta(dir);
  return read.kind === 'meta' ? read.meta.project.key : undefined;
};

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  logged.length = 0;
});

describe('the artifacts relocation step', () => {
  it('runs right after the sessions step', () => {
    expect(RELOCATION_STEPS.indexOf('artifacts')).toBe(RELOCATION_STEPS.indexOf('sessions') + 1);
  });

  it('re-keys the moved project\'s artifacts of every chat, and only them, keeping their updatedAt', async () => {
    const a = await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    const b = await artifact('0190a0b1-0000-7000-8000-000000000202.table', OLD);
    const c = await artifact('0190a0b1-0000-7000-8000-000000000202.notes', ELSEWHERE);
    const updatedAt = '2020-01-02T03:04:05.000Z';
    const meta = JSON.parse(fs.readFileSync(path.join(a, 'meta.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(a, 'meta.json'), JSON.stringify({ ...meta, updatedAt }));
    expect(await runArtifactsStep(moved, same, log)).toEqual({ kind: 'done' });
    expect([await keyOf(a), await keyOf(b), await keyOf(c)]).toEqual([folderKey(NEW), folderKey(NEW), folderKey(ELSEWHERE)]);
    // updatedAt orders the gallery, which a move leaves as it was
    expect((await readArtifactMeta(a))).toMatchObject({ meta: { project: project(NEW), updatedAt } });
  });

  it('lets a chat of the moved project write its artifacts after the step', async () => {
    await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    const page = path.join(artifactFolderOf('0190a0b1-0000-7000-8000-000000000201.chart'), 'index.html');
    const write = { written: page, local: page };
    const chat = { chatId: '0190a0b1-0000-7000-8000-000000000204', projectKey: folderKey(NEW) };
    expect(await artifactWriteBlock(write, chat, false)).toBeDefined();
    await runArtifactsStep(moved, same, log);
    expect(await artifactWriteBlock(write, chat, false)).toBeUndefined();
  });

  it('is idempotent, reading what is left from the files', async () => {
    const a = await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    await runArtifactsStep(moved, same, log);
    const after = fs.readFileSync(path.join(a, 'meta.json'), 'utf8');
    expect(await runArtifactsStep(moved, same, log)).toEqual({ kind: 'done' });
    expect(fs.readFileSync(path.join(a, 'meta.json'), 'utf8')).toBe(after);
  });

  it('takes the target\'s key in a merge, leaving the target\'s own artifacts as they are', async () => {
    const a = await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    const target = await artifact('0190a0b1-0000-7000-8000-000000000205.board', NEW);
    const targetMeta = fs.readFileSync(path.join(target, 'meta.json'), 'utf8');
    expect(await runArtifactsStep(moved, same, log)).toEqual({ kind: 'done' });
    expect([await keyOf(a), await keyOf(target)]).toEqual([folderKey(NEW), folderKey(NEW)]);
    expect(fs.readFileSync(path.join(target, 'meta.json'), 'utf8')).toBe(targetMeta);
  });

  it('takes the path a later relocation moved the project on to', async () => {
    const a = await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    const later = path.join(os.tmpdir(), 'relocate-artifacts', 'later-app');
    await runArtifactsStep(moved, (to) => (to === NEW ? later : to), log);
    expect(await keyOf(a)).toBe(folderKey(later));
  });

  it('leaves an artifact whose meta.json cannot be read, and changes nothing for a worktree folder or an unmoved project', async () => {
    const broken = artifactFolderOf('0190a0b1-0000-7000-8000-000000000203.broken');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'meta.json'), '{');
    const a = await artifact('0190a0b1-0000-7000-8000-000000000201.chart', OLD);
    expect(await runArtifactsStep([{ kind: 'worktree', from: OLD, to: NEW, worktreeId: 'w1' }, { kind: 'project', from: OLD, to: OLD }], same, log)).toEqual({ kind: 'done' });
    expect(await keyOf(a)).toBe(folderKey(OLD));
    await runArtifactsStep(moved, same, log);
    expect(fs.readFileSync(path.join(broken, 'meta.json'), 'utf8')).toBe('{');
    expect(logged.some((line) => line.includes('0190a0b1-0000-7000-8000-000000000203.broken'))).toBe(true);
  });
});
