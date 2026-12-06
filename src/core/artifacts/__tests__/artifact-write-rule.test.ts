import nodeFs from 'node:fs';
import * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
// drive letter (`Z:`) -> the QueryDosDeviceW answer of the share Windows sends it to; any other letter asks Windows
const mapped = vi.hoisted(() => new Map<string, string>());
// This computer as a fixed table, so no rule check here asks Windows for its names or shares.
vi.mock('../../mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal, {
  ...mock.ADMIN_SHARES,
  dosDevice: (name) => mapped.get(name),
})));
import { englishText } from '../../../shared/localized-text';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { createArtifactMeta } from '../artifact-meta';
import { artifactFolderOf, chatArtifactsFolderOf, MAX_ARTIFACTS_PER_CHAT } from '../artifact-paths';
import { artifactWriteBlock, type ArtifactGateScope } from '../artifact-write-rule';
import { writeTargetOf, type WriteTarget } from '../../pi-session/write-target';
import { l } from '../../l10n';

const CHAT = '0190a0b1-0000-7000-8000-00000000000a';
const OTHER = '0190a0b1-0000-7000-8000-00000000000b';
const PROJECT_KEY = path.resolve(os.tmpdir(), 'artifact-rule-project').toLowerCase();
const scope: ArtifactGateScope = { chatId: CHAT, projectKey: PROJECT_KEY };
const CWD = os.tmpdir();

const NO_HOSTS = (): Promise<ReadonlySet<string>> => Promise.resolve(new Set());
// The rule's verdict on a write of `target` resolved as the gate resolves it; undefined also when the write lands on another host.
const blockAt = async (target: string, at: ArtifactGateScope | undefined, readOnly = false, reachesNetwork = false): Promise<string | undefined> => {
  const call = await writeTargetOf({ file_path: target, content: 'x' }, CWD, reachesNetwork, NO_HOSTS);
  const refused = call && 'local' in call ? await artifactWriteBlock(call, at, readOnly) : undefined;
  return refused && englishText(refused);
};
const block = (target: string, at: ArtifactGateScope = scope, readOnly = false): Promise<string | undefined> => blockAt(target, at, readOnly);
const own = (name: string, file = 'index.html'): string => path.join(artifactFolderOf(`${CHAT}.${name}`), ...file.split('/'));
const others = (name: string, file = 'index.html'): string => path.join(artifactFolderOf(`${OTHER}.${name}`), ...file.split('/'));

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('the artifact write rule', () => {
  it('lets a chat write index.html and assets of a new artifact in its own folder, and of its own existing one', async () => {
    expect(await block(own('dashboard'))).toBeUndefined();
    expect(await block(own('dashboard', 'assets/lib/chart.js'))).toBeUndefined();
    fs.mkdirSync(path.dirname(own('table')), { recursive: true });
    expect(await block(own('table'))).toBeUndefined();
  });

  it('leaves a write outside the artifacts folder, and one with no target, to the other rules', async () => {
    expect(await block(path.join(CWD, 'meta.json'))).toBeUndefined();
    expect(await writeTargetOf({ content: 'x' }, CWD, false, NO_HOSTS)).toBeUndefined();
  });

  it('refuses meta.json, every other core file and a chat folder\'s own entries, even of the chat\'s own artifact', async () => {
    for (const target of [own('dashboard', 'meta.json'), own('dashboard', 'state.json'), own('dashboard', 'thumbnail.jpg'), own('dashboard', 'versions/v1.json'), path.join(chatArtifactsFolderOf(CHAT), 'x.html')]) {
      expect(await block(target), target).toMatch(/whose files Damocles writes/);
    }
  });

  it('resolves a relative path against the chat\'s folder, as the tools do', async () => {
    const relative = path.relative(CWD, own('dashboard', 'meta.json'));
    expect(await block(relative)).toMatch(/whose files Damocles writes/);
  });

  it('lets a chat change another chat\'s artifact of its project, and refuses one of another project', async () => {
    fs.mkdirSync(path.dirname(others('shared')), { recursive: true });
    fs.writeFileSync(others('shared'), 'x');
    await createArtifactMeta(path.dirname(others('shared')), { title: 'Shared', project: { key: PROJECT_KEY, path: PROJECT_KEY, name: 'p' }, chatId: OTHER });
    expect(await block(others('shared'))).toBeUndefined();
    fs.mkdirSync(path.dirname(others('foreign')), { recursive: true });
    fs.writeFileSync(others('foreign'), 'x');
    await createArtifactMeta(path.dirname(others('foreign')), { title: 'Foreign', project: { key: 'elsewhere', path: 'elsewhere', name: 'e' }, chatId: OTHER });
    expect(await block(others('foreign'))).toMatch(/another project/);
  });

  it('refuses a new folder, or one without a readable meta.json, inside another chat\'s folder', async () => {
    expect(await block(others('fresh'))).toMatch(/another chat's artifact folder/);
    fs.mkdirSync(path.dirname(others('broken')), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(others('broken')), 'meta.json'), '{');
    expect(await block(others('broken'))).toMatch(/another chat's artifact folder/);
  });

  it(`refuses a ${MAX_ARTIFACTS_PER_CHAT + 1}st artifact in a folder, never a write to an existing one`, async () => {
    const chat = '0190a0b1-0000-7000-8000-00000000000d';
    const at = (name: string, file = 'index.html'): string => path.join(artifactFolderOf(`${chat}.${name}`), ...file.split('/'));
    for (let i = 0; i < MAX_ARTIFACTS_PER_CHAT; i++) fs.mkdirSync(path.dirname(at(`a${i}`)), { recursive: true });
    fs.mkdirSync(path.join(chatArtifactsFolderOf(chat), 'a0.lock'));
    expect(await block(at('one-more'), { chatId: chat, projectKey: PROJECT_KEY })).toMatch(/already has 100 artifacts/);
    expect(await block(at('a5', 'assets/x.js'), { chatId: chat, projectKey: PROJECT_KEY })).toBeUndefined();
  });

  it('counts new artifacts another write is starting, so concurrent first writes cannot pass the cap together', async () => {
    // a chat of its own: the rule's reservations outlive a test
    const chat = '0190a0b1-0000-7000-8000-00000000000c';
    const at = (name: string, file = 'index.html'): string => path.join(artifactFolderOf(`${chat}.${name}`), ...file.split('/'));
    for (let i = 0; i < MAX_ARTIFACTS_PER_CHAT - 1; i++) fs.mkdirSync(path.dirname(at(`b${i}`)), { recursive: true });
    const verdicts = await Promise.all(['n1', 'n2', 'n3'].map((name) => block(at(name), { chatId: chat, projectKey: PROJECT_KEY })));
    expect(verdicts.filter((verdict) => verdict === undefined)).toHaveLength(1);
    // the one let start may write again before its folder exists
    expect(await block(at(['n1', 'n2', 'n3'][verdicts.indexOf(undefined)]!, 'assets/x.js'), { chatId: chat, projectKey: PROJECT_KEY })).toBeUndefined();
  });

  it('refuses every write there for a read-only agent and for a chat that writes no artifacts', async () => {
    expect(await block(own('dashboard'), scope, true)).toMatch(/read-only agent/);
    expect(await block(own('dashboard'), { refused: l('Artifacts are turned off in Settings, so this chat writes none.') })).toMatch(/turned off in Settings/);
    expect(await blockAt(own('dashboard'), undefined)).toMatch(/This chat writes no artifacts/);
    expect(await blockAt(path.join(CWD, 'x.html'), undefined)).toBeUndefined();
  });

  it('judges a write through this computer\'s loopback admin share as the drive it names, and leaves other hosts untouched', async () => {
    expect(await blockAt('\\\\fileserver\\share\\meta.json', scope, false, true)).toBeUndefined();
    if (process.platform !== 'win32') return;
    const target = own('dashboard', 'meta.json');
    expect(await blockAt(`\\\\localhost\\${target[0]}$${target.slice(2)}`, scope, false, true)).toMatch(/whose files Damocles writes/);
  });

  it.runIf(process.platform === 'win32')('judges a drive letter mapped onto this computer\'s admin share as the drive it names, and one mapped elsewhere not at all', async () => {
    const target = own('dashboard', 'meta.json');
    mapped.set('Z:', `\\Device\\LanmanRedirector\\;Z:0000000000012345\\localhost\\${target[0]}$`);
    mapped.set('Y:', '\\Device\\LanmanRedirector\\;Y:0000000000012345\\fileserver\\share');
    expect(await blockAt(`Z:${target.slice(2)}`, scope, false, true)).toMatch(/whose files Damocles writes/);
    expect(await blockAt(`Y:${target.slice(2)}`, scope, false, true)).toBeUndefined();
  });

  it('reads the paths it judges off the host thread', async () => {
    const call = await writeTargetOf({ file_path: own('dashboard'), content: 'x' }, CWD, false, NO_HOSTS);
    const lstat = vi.spyOn(nodeFs, 'lstatSync');
    const stat = vi.spyOn(nodeFs, 'statSync');
    const realpath = vi.spyOn(fs.realpathSync, 'native');
    syncBuiltinESMExports();
    onTestFinished(() => {
      lstat.mockRestore();
      stat.mockRestore();
      realpath.mockRestore();
      syncBuiltinESMExports();
    });
    expect(await artifactWriteBlock(call as WriteTarget, scope, false)).toBeUndefined();
    expect([...lstat.mock.calls, ...stat.mock.calls, ...realpath.mock.calls]).toEqual([]);
  });
});
