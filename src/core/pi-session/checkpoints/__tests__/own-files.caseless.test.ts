import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ControlEntry } from '../../../control-files';

// Linux read as darwin, whose default volume compares names without case; the modules are read again below, since the setup files'
// walk host has read the platform already.
const caseless = vi.hoisted(() => {
  if (process.platform !== 'linux') return false;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  return true;
});

const registry = vi.hoisted(() => ({ entries: [] as ControlEntry[] }));
vi.mock('../../../control-files', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../control-files')>()),
  controlRegistry: async () => registry.entries,
}));
vi.mock('../../../mapped-drives', (importOriginal) => import('../../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal)));

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'own-files-caseless-')));
const project = path.join(root, 'project');
fs.mkdirSync(project, { recursive: true });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const entry = (p: string, cls: ControlEntry['class'], extent: ControlEntry['extent']): ControlEntry => ({ path: p, class: cls, extent });

describe.runIf(caseless)("Damocles' own files on a volume that compares names without case", () => {
  it('are placed whatever the case the work tree and the entries are spelled in, as the gate compares them', async () => {
    vi.resetModules();
    const { ownFilesIn } = await import('../exclusions');
    registry.entries = [entry(path.join(project, 'Secrets'), 'credential', 'folder'), entry(path.join(project, 'db', 'State.vscdb'), 'state', 'siblings')];
    expect(await ownFilesIn(project.toUpperCase())).toEqual([{ path: 'Secrets', siblings: false }, { path: 'db/State.vscdb', siblings: true }]);
    registry.entries = [entry(path.join(project, 'state.vscdb'), 'credential', 'siblings')];
    expect(await ownFilesIn(path.join(project, 'STATE.VSCDB.d', 'tree'))).toEqual([{ path: '', siblings: false }]);
    registry.entries = [entry(path.join(project, 'secrets'), 'credential', 'folder'), entry(path.join(project, 'SECRETS', 'key'), 'credential', 'file')];
    expect(await ownFilesIn(project)).toEqual([{ path: 'secrets', siblings: false }]);
  });
});
