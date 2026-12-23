import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';

beforeAll(async () => {
  await initPiLoader();
});

const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfg-ext-')));
afterAll(() => fs.rmSync(project, { recursive: true, force: true }));
fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
const AUTH = path.join(PI_AGENT_DIR, 'auth.json');
fs.writeFileSync(AUTH, '{}\n');
fs.writeFileSync(path.join(project, '.mcp.json'), '{}\n');

const extension = (input: Record<string, unknown>, tool = 'my_extension_tool') => controlFileVerdict(tool, input, project, { mcpReadOnly: false });

// a review of a large change: about 1,000 paths and URLs in 40 KB of markdown
const REVIEW = Array.from({ length: 1000 }, (_, k) => `- src/module-${k}/file-${k}.ts: see https://example.com/issues/${k}`).join('\n');

describe("a pi extension's tool, whose strings may name files it opens", () => {
  it('reads long and multi-line text for the control paths it spells, within the bounds of one decision', async () => {
    expect(REVIEW.length).toBeGreaterThan(40_000);
    expect(await extension({ body: REVIEW })).toBeUndefined();
    expect(await extension({ body: `${REVIEW}\ncat ~/.damocles/pi/agent/auth.json\n` })).toMatchObject({ block: { kind: 'credential' } });
  });

  it('reads prose that names a project control file as text, never as a write of it', async () => {
    expect(await extension({ notes: 'Add the server to .mcp.json, then restart.' })).toBeUndefined();
    expect(await extension({ message: 'update .mcp.json' })).toBeUndefined();
  });

  it('reads a whole path, and a value under a key named like a path, as a file the tool may write', async () => {
    expect(await extension({ path: '.mcp.json' })).toMatchObject({ ask: { kind: 'mcp' } });
    expect(await extension({ file_path: '.mcp.json' })).toMatchObject({ ask: { kind: 'mcp' } });
    expect(await extension({ options: { destination: '.mcp.json' } })).toMatchObject({ ask: { kind: 'mcp' } });
    expect(await extension({ anything: AUTH })).toMatchObject({ block: { kind: 'credential' } });
    expect(await extension({ anything: '~/.damocles/pi/agent/auth.json' })).toMatchObject({ block: { kind: 'credential' } });
  });

  // win32 reads a lone `/` as no path of this computer, so only a home-folder chat's `.` names a folder there
  it('blocks a value naming a folder that holds sign-in files, with a reason saying so', async () => {
    const inHome = (input: Record<string, unknown>) => controlFileVerdict('my_extension_tool', input, os.homedir(), { mcpReadOnly: false });
    const holdsSignIns = { block: { kind: 'credential', reason: { message: expect.stringContaining('names a folder that holds your sign-ins') } } };
    expect(await inHome({ path: '.' })).toMatchObject(holdsSignIns);
    expect(await inHome({ sep: '/' })).toEqual(process.platform === 'win32' ? undefined : expect.objectContaining(holdsSignIns));
    expect(await extension({ anything: AUTH })).not.toMatchObject(holdsSignIns);
  });

  it('reads a value under a path key through the links it names', async () => {
    const link = path.join(project, 'keys');
    fs.symlinkSync(PI_AGENT_DIR, link, 'junction');
    try {
      expect(await extension({ target: 'keys/auth.json' })).toMatchObject({ block: { kind: 'credential' } });
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  it('is judged as an extension\'s, whatever its name, when Damocles did not register it', async () => {
    expect(await controlFileVerdict('SearchMemories', { query: '~/.damocles/pi/agent/auth.json' }, project, { mcpReadOnly: false, foreign: true })).toMatchObject({ block: { kind: 'credential' } });
    expect(await controlFileVerdict('Read', { file_path: 'a.txt', notes: '~/.damocles/pi/agent/auth.json' }, project, { mcpReadOnly: false, foreign: true })).toMatchObject({ block: { kind: 'credential' } });
  });
});
