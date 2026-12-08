import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { projectAssetRefusal } from '../permission-gate';
import { createVsCodeFileConfinement } from '../../../vscode/platform/file-confinement';
import { ProjectFiles } from '../../design/citations';
import { inventoryProblems, type InventoryInput } from '../../design/inventory';
import { designToolFiles, designToolProjectPaths } from '../../design/project-reads';
import { englishText } from '../../../shared/localized-text';

const confinement = createVsCodeFileConfinement();

beforeAll(async () => {
  await initPiLoader();
});

const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfg-design-')));
afterAll(() => fs.rmSync(project, { recursive: true, force: true }));
fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
const AUTH = path.join(PI_AGENT_DIR, 'auth.json');
fs.writeFileSync(AUTH, '{}\n');
fs.writeFileSync(path.join(project, 'Page.vue'), '<template />\n');
fs.symlinkSync(PI_AGENT_DIR, path.join(project, 'keys'), 'junction');

const call = (tool: string, input: Record<string, unknown>) => controlFileVerdict(tool, input, project, { mcpReadOnly: false });
const inventory = (fields: Record<string, unknown>) => ({ stack: 'Vue 3', components: [], screens: [], types: [], ...fields });
const CREDENTIAL = { block: { kind: 'credential' } };

describe('a design tool, judged by the project files it opens', () => {
  it("reads Inventory's routes and other text as text, never as paths", async () => {
    // off Windows the root route `/` spells the folder that holds every sign-in file
    for (const route of ['/', '~', os.homedir(), AUTH]) {
      expect(await call('Inventory', inventory({ screens: [{ id: 'home', entry: 'Page.vue', route }] })), route).toBeUndefined();
    }
    expect(await call('Inventory', inventory({ stack: '~/.damocles/pi/agent/auth.json', components: [{ name: 'Page', path: 'Page.vue', props: [AUTH] }] }))).toBeUndefined();
  });

  it('blocks Inventory on a credential file each reference names, through a link of the project', async () => {
    expect(await call('Inventory', inventory({ components: [{ name: 'K', path: 'keys/auth.json' }] }))).toMatchObject(CREDENTIAL);
    expect(await call('Inventory', inventory({ components: [{ name: 'K', path: 'keys/auth.json', line: 1 }] }))).toMatchObject(CREDENTIAL);
    expect(await call('Inventory', inventory({ screens: [{ id: 's', entry: 'keys/auth.json' }] }))).toMatchObject(CREDENTIAL);
    expect(await call('Inventory', inventory({ types: [{ name: 'T', path: 'keys/auth.json:1', fields: [] }] }))).toMatchObject(CREDENTIAL);
    expect(await call('Inventory', inventory({ stores: [{ name: 'S', path: 'keys/auth.json' }] }))).toMatchObject(CREDENTIAL);
    expect(await call('Inventory', inventory({ actions: [{ name: 'A', path: 'keys/auth.json' }] }))).toMatchObject(CREDENTIAL);
  });

  it('blocks ExtractTokens on a credential file it names to scan or cite', async () => {
    expect(await call('ExtractTokens', { files: ['keys/auth.json'] })).toMatchObject(CREDENTIAL);
    expect(await call('ExtractTokens', { files: [], declared: [{ name: '--x', value: '1', cite: 'keys/auth.json:1' }] })).toMatchObject(CREDENTIAL);
    expect(await call('ExtractTokens', { files: [], breakpoints: [{ name: 'md', value: '768px', cite: 'keys/auth.json:1' }] })).toMatchObject(CREDENTIAL);
    // a citation without a line opens nothing; ExtractTokens refuses it unread
    expect(await call('ExtractTokens', { files: [], declared: [{ name: '--x', value: '1', cite: 'keys/auth.json' }] })).toBeUndefined();
  });

  // the tool's own confinement reads both, so only the gate keeps them closed
  it('blocks a credential the tool would read: a hard link of it in the project, and the file below a working folder that holds it', async () => {
    fs.linkSync(AUTH, path.join(project, 'copy.json'));
    const linked = inventory({ components: [{ name: 'K', path: 'copy.json' }] });
    expect(await inventoryProblems(linked as InventoryInput, designToolFiles('Inventory', linked, project, confinement))).toEqual([]);
    expect(await call('Inventory', linked)).toMatchObject(CREDENTIAL);
    const home = fs.realpathSync.native(os.homedir());
    const below = path.relative(home, fs.realpathSync.native(AUTH)).split(path.sep).join('/');
    const named = inventory({ components: [{ name: 'K', path: below }] });
    expect(await inventoryProblems(named as InventoryInput, designToolFiles('Inventory', named, home, confinement))).toEqual([]);
    expect(await controlFileVerdict('Inventory', named, home, { mcpReadOnly: false })).toMatchObject(CREDENTIAL);
    expect(await controlFileVerdict('ExtractTokens', { files: [], declared: [{ name: '--x', value: '{', cite: `${below}:1` }] }, home, { mcpReadOnly: false })).toMatchObject(CREDENTIAL);
  });

  it('runs Inventory over project files that are no control files', async () => {
    expect(await call('Inventory', inventory({ components: [{ name: 'Page', path: 'Page.vue', line: 1 }], screens: [{ id: 'home', entry: 'Page.vue', route: '/' }] }))).toBeUndefined();
  });

  it('reads no text of a design tool that opens no project file', async () => {
    expect(await call('RecordDecision', { title: '/', chosen: AUTH, source: { kind: 'chat', ref: '~/.damocles/pi/agent/auth.json' } })).toBeUndefined();
    expect(await call('StartDesign', { title: 'Root', brief: `Redesign / and ${os.homedir()}` })).toBeUndefined();
  });
});

describe("a design tool's project files", () => {
  it('names each file the confinement may open once, and none it refuses unread', () => {
    const refs = inventory({ components: [{ name: 'A', path: 'Page.vue' }, { name: 'B', path: 'Page.vue', line: 1 }, { name: 'C', path: 'C:x' }, { name: 'D', path: '../x.vue' }, { name: 'E', path: 'a/./b.vue' }] });
    expect(designToolProjectPaths('Inventory', refs, project)).toEqual([path.join(project, 'Page.vue')]);
  });

  it('are the only files the tool reads', async () => {
    const files = designToolFiles('Inventory', inventory({ components: [{ name: 'A', path: 'Page.vue' }] }), project, confinement);
    expect(await files.readLines('Page.vue')).toEqual(['<template />', '']);
    expect(await files.readLines('copy.json')).toMatch(/was not checked for this call/);
    expect(await new ProjectFiles(project, confinement, []).readLines('Page.vue')).toMatch(/was not checked for this call/);
  });
});

describe('a file a running tool found in a file and copies (projectAssetRefusal)', () => {
  const handler = (rules: Record<string, 'allow' | 'ask' | 'deny'>) => ({
    sessionCwd: () => project,
    matchRule: async (tool: string, input: Record<string, unknown>) => rules[`${tool}(${String(input['file_path'] ?? input['path'])})`] ?? null,
  });
  fs.writeFileSync(path.join(project, 'font.woff2'), 'wOF2');

  it('is judged as an ImportAsset of its path: the control files, then the Read and ImportAsset rules', async () => {
    expect(await projectAssetRefusal(handler({}), 'font.woff2')).toBeUndefined();
    // ExtractTokens shows each as the whole sentence after the font it skipped (design-file-tools.test.ts)
    expect(englishText((await projectAssetRefusal(handler({}), 'keys/auth.json'))!)).toBe('This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.');
    expect(englishText((await projectAssetRefusal(handler({ [`Read(${path.join(project, 'font.woff2')})`]: 'deny' }), 'font.woff2'))!)).toBe('Permission denied by a rule in your Damocles settings.');
    expect(englishText((await projectAssetRefusal(handler({ 'ImportAsset(font.woff2)': 'deny' }), 'font.woff2'))!)).toBe('Permission denied by a rule in your Damocles settings.');
    expect(englishText((await projectAssetRefusal(handler({ [`Read(${path.join(project, 'font.woff2')})`]: 'ask' }), 'font.woff2'))!)).toBe('A rule in your Damocles settings asks before this file is read, so it was not copied; copy it with ImportAsset to be asked.');
    expect(englishText((await projectAssetRefusal(handler({}), 'C:font.woff2'))!)).toBe('C:font.woff2 is not a project path every reader opens as the same file, so it was not copied.');
  });
});
