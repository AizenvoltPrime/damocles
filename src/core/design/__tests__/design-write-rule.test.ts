import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { designFilesWriteBlock, designWriteBlock, type DesignScope } from '../design-write-rule';
import { designFolderOf } from '../design-paths';
import { CASELESS } from '../../name-case';
import { BROWSER_PI_TOOL_NAMES, DESIGN_BROWSER_TOOL_NAMES, designBrowserAllows } from '../../pi-session/tools/browser-tools';
import { provenReadOnlyShell, type ChatMachine } from '../../pi-session/proven-shell';
import { writeTargetOf, type WriteTarget } from '../../pi-session/write-target';

const windows = process.platform === 'win32';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'design-rule-project-')));
const FOLDER = designFolderOf('parent-1.design');
const scope: DesignScope = { folder: FOLDER, cwd: PROJECT };

const write = (filePath: string): string | undefined => designWriteBlock('Write', { file_path: filePath, content: 'x' }, scope);
const edit = (filePath: string): string | undefined => designWriteBlock('Edit', { file_path: filePath, old_string: 'a', new_string: 'b' }, scope);
// An empty PowerShell PATH, so PowerShell finds no script for any command.
const machine: ChatMachine = {
  platform: process.platform,
  allowedNetworkHosts: () => Promise.resolve(new Set<string>()),
  powerShellSearch: () => Promise.resolve({ path: '', pathext: undefined, pwshHome: undefined }),
  lookupFolders: () => Promise.resolve([]),
};
const shell = async (tool: string, command: string, at: DesignScope = scope): Promise<string | undefined> =>
  designWriteBlock(tool, { command }, at, { shellVerdict: await provenReadOnlyShell(tool, { command }, machine, PROJECT) });
const filesBlock = async (input: Record<string, unknown>, cwd: string): Promise<string | undefined> =>
  designFilesWriteBlock((await writeTargetOf(input, cwd, false, machine.allowedNetworkHosts)) as WriteTarget);

const canLink = (() => {
  const probe = path.join(PROJECT, 'link-probe');
  try {
    fs.symlinkSync(PROJECT, probe, 'junction');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
})();

beforeEach(() => {
  fs.rmSync(FOLDER, { recursive: true, force: true });
  fs.mkdirSync(path.join(FOLDER, 'screens'), { recursive: true });
});
afterAll(() => {
  fs.rmSync(PROJECT, { recursive: true, force: true });
  fs.rmSync(FOLDER, { recursive: true, force: true });
});

describe('a design chat writes only its design folder (PD-4)', () => {
  it('allows design.md, screens, variants and shared styles and scripts', () => {
    expect(write(path.join(FOLDER, 'shared', 'base.css'))).toBeUndefined();
    expect(edit(path.join(FOLDER, 'shared', 'app.js'))).toBeUndefined();
    expect(write(path.join(FOLDER, 'design.md'))).toBeUndefined();
    expect(write(path.join(FOLDER, 'screens', 'S1-contacts.html'))).toBeUndefined();
    expect(edit(path.join(FOLDER, 'variants', 'S1-a.html'))).toBeUndefined();
  });

  it('blocks a project file, a relative path and a path that climbs out', () => {
    expect(write(path.join(PROJECT, 'src', 'app.ts'))).toMatch(/only files in its design folder/);
    expect(write('screens/S1.html')).toMatch(/only files in its design folder/);
    expect(write(path.join(FOLDER, '..', 'other', 'design.md'))).toMatch(/outside it/);
    expect(write(path.join(path.dirname(FOLDER), '.state', 'design', 'link.json'))).toMatch(/outside it/);
    expect(designWriteBlock('Write', { content: 'x' }, scope)).toMatch(/names no file/);
  });

  it('blocks every file core owns, and every other file the designer does not write (D65)', () => {
    for (const owned of ['manifest.json', 'decisions.md', 'inventory.json', 'tokens.css', 'assets/x.png', 'references/R1.png', 'feedback/F1.json', 'screens/S1.journey.json', 'screens/S1.journey.spec.ts', 'notes.txt', 'screens/a/b.html', 'screens/x.css', 'foo/bar.js', 'shared/a/b.css', 'shared/logo.png']) {
      expect(write(path.join(FOLDER, ...owned.split('/')))).toMatch(/writes only design\.md, screens\/<name>\.html, shared\/<name>\.css, shared\/<name>\.js and files under variants\//);
    }
    expect(designWriteBlock('GenerateImage', { file_path: path.join(FOLDER, 'hero.png'), prompt: 'x' }, scope)).toMatch(/writes only design\.md/);
  });

  it('allows the designer files in any ASCII case only where the file system compares names without case', () => {
    for (const designer of ['Design.MD', 'SCREENS/S1.HTML', 'Variants/A/b.png']) expect(write(path.join(FOLDER, ...designer.split('/'))) === undefined, designer).toBe(CASELESS);
    expect(designWriteBlock('GenerateImage', { file_path: path.join(FOLDER, 'variants', 'a', 'b.png'), prompt: 'x' }, scope)).toBeUndefined();
  });

  it('refuses a spelling a file system opens as another name: a trailing dot or space, a non-ASCII fold, a device name', () => {
    // NTFS strips a trailing dot or space; case-insensitive APFS reads `ſ` as `s`.
    for (const alias of ['tokens.css.', 'tokens.css ', 'design.md.', 'tokenſ.css', 'deſign.md', 'screens/S1.journey.jſon', 'variants/CON', 'screens/nul.html', 'variants/a/lpt1.png']) {
      expect(write(path.join(FOLDER, ...alias.split('/')))).toMatch(/writes only design\.md|outside it/);
    }
  });

  it.runIf(windows)('reads the folder and core-owned names case-blind, and a \\\\?\\ spelling as the path it names', () => {
    expect(write(path.join(FOLDER.toUpperCase(), 'design.md'))).toBeUndefined();
    expect(write(path.join(FOLDER, 'MANIFEST.JSON'))).toMatch(/writes only design\.md/);
    expect(write(`\\\\?\\${path.join(FOLDER, 'design.md')}`)).toBeUndefined();
    expect(write(`\\\\?\\${path.join(PROJECT, 'a.ts')}`)).toMatch(/only files in its design folder/);
  });

  it.runIf(canLink)('blocks a junction or link in the folder that leads into the project', () => {
    fs.symlinkSync(PROJECT, path.join(FOLDER, 'screens', 'jn'), 'junction');
    expect(write(path.join(FOLDER, 'screens', 'jn', 'evil.html'))).toMatch(/reaches outside it through a link/);
  });

  it('blocks a hard link to a project file', () => {
    const victim = path.join(PROJECT, 'victim.html');
    fs.writeFileSync(victim, 'x');
    const linked = path.join(FOLDER, 'screens', 'S1-hard.html');
    fs.linkSync(victim, linked);
    expect(write(linked)).toMatch(/outside it/);
  });

  const realHome = fs.realpathSync.native(os.homedir());
  it.runIf(realHome !== os.homedir())('accepts the folder through another spelling of the home folder, such as its 8.3 name', () => {
    expect(write(path.join(realHome, path.relative(os.homedir(), FOLDER), 'design.md'))).toBeUndefined();
  });

  it('runs only shell commands proven read-only, in every mode', async () => {
    expect(await shell('Bash', 'ls -la')).toBeUndefined();
    expect(await shell('Bash', 'echo x > a.txt')).toMatch(/proven read-only/);
    expect(await shell('PowerShell', 'Set-Content a.txt x')).toMatch(/proven read-only/);
    expect(await shell('PowerShell', 'Get-ChildItem')).toBeUndefined();
  });

  it('refuses a shell call the gate took no read-only verdict for', () => {
    expect(designWriteBlock('Bash', { command: 'ls -la' }, scope)).toMatch(/no read-only verdict was taken/);
  });

  it('says why the classifier refused a shell command, and how to read instead', async () => {
    expect(await shell('Bash', 'diff <(a) <(b)')).toBe(
      'A design chat runs only shell commands proven read-only; this one is not: process substitution (`<(`) is not allowed. Read files with Read (offset and limit for a range), Grep and Glob.',
    );
    expect(await shell('Bash', "sed -n '1w x' f")).toMatch(/this one is not: `sed` script command `w` is not allowed/);
  });

  it('refuses a write whose target may reach a network host without resolving it', () => {
    expect(designWriteBlock('Write', { file_path: path.join(FOLDER, 'design.md'), content: 'x' }, scope, { reachesNetwork: true })).toMatch(/is outside it/);
  });

  it('lets the browser only look (PD-25)', () => {
    for (const name of DESIGN_BROWSER_TOOL_NAMES) expect(designWriteBlock(name, {}, scope)).toBeUndefined();
    for (const name of ['BrowserClick', 'BrowserType', 'BrowserEvaluate', 'BrowserSelect', 'BrowserFill', 'BrowserDrag', 'BrowserAct', 'BrowserUpload', 'BrowserIntercept', 'BrowserRequestInput']) {
      expect(designBrowserAllows(name)).toBe(false);
      expect(designWriteBlock(name, {}, scope)).toMatch(/only look at pages/);
    }
    expect(designWriteBlock('Read', { file_path: path.join(PROJECT, 'a.ts') }, scope)).toBeUndefined();
    const excluded = BROWSER_PI_TOOL_NAMES.filter((name) => !DESIGN_BROWSER_TOOL_NAMES.has(name)).sort();
    expect(excluded).toEqual(['BrowserAct', 'BrowserClick', 'BrowserDrag', 'BrowserEvaluate', 'BrowserFill', 'BrowserIntercept', 'BrowserRequestInput', 'BrowserSelect', 'BrowserType', 'BrowserUpload']);
    for (const name of DESIGN_BROWSER_TOOL_NAMES) expect(BROWSER_PI_TOOL_NAMES).toContain(name);
  });

  it('refuses every other spelling of a core-owned file: a stream suffix, and any case on every platform', () => {
    expect(write(path.join(FOLDER, 'inventory.json::$DATA'))).toMatch(/no ":"|writes only design\.md/);
    expect(write(path.join(FOLDER, 'tokens.css:x'))).toMatch(/no ":"|writes only design\.md/);
    expect(write(path.join(FOLDER, 'design.md:x'))).toMatch(/no ":"|writes only design\.md/);
    expect(write(path.join(FOLDER, 'assets::$INDEX_ALLOCATION', 'x.png'))).toMatch(/no ":"|writes only design\.md/);
    expect(write(path.join(FOLDER, 'Inventory.JSON'))).toMatch(/writes only design\.md/);
    expect(write(path.join(FOLDER, 'screens', 'S1.Journey.Spec.TS'))).toMatch(/writes only design\.md/);
  });

  it.runIf(canLink)('refuses a shared/ that is a link to the folder or the project, whose files would be core-owned or outside', () => {
    fs.symlinkSync(FOLDER, path.join(FOLDER, 'shared'), 'junction');
    expect(write(path.join(FOLDER, 'shared', 'tokens.css'))).toMatch(/writes only design\.md/);
    fs.unlinkSync(path.join(FOLDER, 'shared'));
    fs.symlinkSync(PROJECT, path.join(FOLDER, 'shared'), 'junction');
    expect(write(path.join(FOLDER, 'shared', 'app.js'))).toMatch(/reaches outside it through a link/);
  });

  it.runIf(canLink)('refuses a link in the folder whose target is a core-owned file of the folder', () => {
    fs.mkdirSync(path.join(FOLDER, 'variants'), { recursive: true });
    fs.symlinkSync(FOLDER, path.join(FOLDER, 'variants', 'up'), 'junction');
    expect(write(path.join(FOLDER, 'variants', 'up', 'manifest.json'))).toMatch(/writes only design\.md/);
    expect(write(path.join(FOLDER, 'variants', 'up', 'design.md'))).toBeUndefined();
  });

  it('runs nothing and writes nothing for a chat whose design role cannot be read, and lets it read', () => {
    const unreadable: DesignScope = { unreadable: true };
    for (const [tool, input] of [
      ['Write', { file_path: path.join(FOLDER, 'design.md'), content: 'x' }],
      ['Edit', { file_path: path.join(PROJECT, 'a.ts'), old_string: 'a', new_string: 'b' }],
      ['GenerateImage', { file_path: path.join(FOLDER, 'variants', 'a.png'), prompt: 'x' }],
      ['Bash', { command: 'ls -la' }],
      ['PowerShell', { command: 'Get-ChildItem' }],
      ['FinishDesign', {}],
      ['StartDesign', {}],
      ['BrowserClick', { ref: 'e1' }],
      ['mcp__figma__post_comment', {}],
    ] as const) {
      expect(designWriteBlock(tool, input, unreadable)).toMatch(/design role cannot be read/);
    }
    expect(designWriteBlock('mcp__figma__get_file', {}, unreadable, { mcpReadOnly: true })).toBeUndefined();
    expect(designWriteBlock('Read', { file_path: path.join(PROJECT, 'a.ts') }, unreadable)).toBeUndefined();
    expect(designWriteBlock('Grep', { pattern: 'x' }, unreadable)).toBeUndefined();
    for (const name of DESIGN_BROWSER_TOOL_NAMES) expect(designWriteBlock(name, {}, unreadable)).toBeUndefined();
  });

  it('runs no forge tool and no theme tool, with a role that cannot be read either', () => {
    for (const at of [scope, { ...scope, superseded: true as const }, { unreadable: true as const }]) {
      for (const tool of ['ThemeRead', 'ThemeSet', 'ThemeSchedule']) expect(designWriteBlock(tool, {}, at), tool).toBe('A design chat cannot use the theme tools.');
      expect(designWriteBlock('ForgeIssues', {}, at)).toBe('A design chat cannot use the GitHub and GitLab tools.');
    }
  });

  it('keeps every chat\'s write tools to the designer files of the designs folder, resolving a path as the tools do (D65)', async () => {
    const chat = path.dirname(FOLDER);
    expect(await filesBlock({ file_path: path.join(FOLDER, 'design.md') }, PROJECT)).toBeUndefined();
    expect(await filesBlock({ file_path: path.join(PROJECT, 'src', 'a.ts') }, PROJECT)).toBeUndefined();
    expect(await filesBlock({ file_path: path.join('.state', 'design', 'link.json') }, chat)).toMatch(/is in the designs folder/);
    expect(await filesBlock({ file_path: 'design.md' }, chat)).toMatch(/is in the designs folder/);
    expect(await filesBlock({ file_path: path.join('..', 'design.md') }, chat)).toMatch(/is in the designs folder/);
    expect(await filesBlock({ file_path: path.join('design', 'screens', 'x.html') }, chat)).toBeUndefined();
    expect(await filesBlock({ file_path: 'manifest.json' }, FOLDER)).toMatch(/StartDesign, Inventory, ExtractTokens.* of a design folder there, <chat id>\/<name>\/\.$/);
    expect(await filesBlock({ file_path: `~/${path.relative(os.homedir(), path.join(FOLDER, 'tokens.css')).split(path.sep).join('/')}` }, PROJECT)).toMatch(/is in the designs folder/);
    expect(await filesBlock({ file_path: path.join(FOLDER, 'tokenſ.css') }, PROJECT)).toMatch(/is in the designs folder/);
  });

  it.runIf(canLink)('judges every chat\'s write through a link by each of its paths that lies in the designs folder', async () => {
    const state = path.join(path.dirname(FOLDER), '.state', 'design');
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(path.join(FOLDER, 'variants'), { recursive: true });
    const intoDesign = path.join(PROJECT, 'jn');
    fs.symlinkSync(FOLDER, intoDesign, 'junction');
    fs.symlinkSync(state, path.join(FOLDER, 'variants', 'st'), 'junction');
    fs.symlinkSync(PROJECT, path.join(FOLDER, 'variants', 'proj'), 'junction');
    try {
      expect(await filesBlock({ file_path: path.join(intoDesign, 'manifest.json') }, PROJECT)).toMatch(/is in the designs folder/);
      expect(await filesBlock({ file_path: path.join(intoDesign, 'design.md') }, PROJECT)).toBeUndefined();
      expect(await filesBlock({ file_path: path.join(FOLDER, 'variants', 'st', 'link.json') }, PROJECT)).toMatch(/is in the designs folder/);
      expect(await filesBlock({ file_path: path.join(FOLDER, 'variants', 'proj', 'a.ts') }, PROJECT)).toBeUndefined();
    } finally {
      fs.unlinkSync(intoDesign);
      fs.rmSync(state, { recursive: true, force: true });
    }
  });

  it('refuses a designer file name that is a hard link, since it shares a file another name may own', async () => {
    const owned = path.join(FOLDER, 'manifest.json');
    fs.writeFileSync(owned, '{}');
    fs.mkdirSync(path.join(FOLDER, 'variants'), { recursive: true });
    fs.linkSync(owned, path.join(FOLDER, 'variants', 'm.json'));
    expect(await filesBlock({ file_path: path.join(FOLDER, 'variants', 'm.json') }, PROJECT)).toMatch(/is in the designs folder/);
  });

  it('blocks Bash when its shell is one the read-only check cannot read', async () => {
    expect(await shell('Bash', 'ls', { ...scope, shellPath: '/usr/bin/fish' })).toMatch(/cannot read/);
    expect(await shell('Bash', 'ls', { ...scope, shellPath: '/bin/bash' })).toBeUndefined();
  });
});
