import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesignPreviewHost } from '../../../platform/design-preview';
import { designDocViewports, designPreviewAnswer, designPreviewInfo, inventoryBreakpointValues, readPreviewFile, readServedDesignFile, resolveDesignViewports, screenFactsOf } from '../design-preview';
import { designFolderOf, designStateDirOf, MAX_SCREEN_BYTES } from '../design-paths';
import { updateDesignLink } from '../design-state';
import { readManifest } from '../design-files';
import { TOOL_EDIT } from '../../../shared/tool-names';
import { HOOK_INPUT_DETAIL_KEY } from '../../../shared/types/session';
import { clearGateDetails, recordHookInput } from '../../pi-session/gate-details';
import { SessionDesign } from '../session-design';
import { clearDesigns, designHarness, fakeSession, type DesignHarness } from './design-harness';

const DESIGN = 'contacts-1a2b3c4d.design';
const role = (ruleSet: 'full' | 'reduced' = 'full') => ({ id: 'role', type: 'custom', customType: 'damocles.design', data: { v: 1, designId: DESIGN, parentSessionId: 'parent-1', ruleSet, title: 'Contacts' } });
const link = () => ({ id: 'link', type: 'custom', customType: 'damocles.design-link', data: { v: 1, designId: DESIGN, folder: designFolderOf(DESIGN), parentSessionId: 'parent-1', title: 'Contacts' } });

const DESIGN_MD = ['---', 'app: Vue 3', 'viewports:', '  primary: xl', '  checked: [base, sm, 1100, nope]', '  journey: [md]', '---', '# Contacts', ''].join('\n');
const SCREEN = '<!doctype html><html data-ds-screen="S1" data-ds-states="default empty x&quot;]{} default"><head><title> Contacts </title></head><body></body></html>';

function writeDesign(files: Record<string, string>): string {
  const folder = designFolderOf(DESIGN);
  for (const [relPath, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(folder, relPath)), { recursive: true });
    fs.writeFileSync(path.join(folder, relPath), content);
  }
  return folder;
}

const inventory = (values: Record<string, number>): string => JSON.stringify({ schemaVersion: 1, stack: 'Vue', tokens: null, breakpoints: { source: 'tailwind', values }, components: [], screens: [], types: [], stores: [], actions: [] });

function previewHost(): DesignPreviewHost & { opens: unknown[][]; changes: unknown[][]; shows: boolean } {
  const opens: unknown[][] = [];
  const changes: unknown[][] = [];
  const host = {
    opens,
    changes,
    shows: true,
    open: async (...args: unknown[]) => {
      opens.push(args);
      return host.shows;
    },
    changed: (...args: unknown[]) => {
      changes.push(args);
    },
    capture: () => Promise.reject(new Error('No design runner')),
    render: () => Promise.reject(new Error('No design runner')),
    probe: () => Promise.reject(new Error('No design runner')),
    journey: () => Promise.reject(new Error('unused')),
    replayJourney: () => Promise.reject(new Error('unused')),
  };
  return host;
}

function withPreview(harness: DesignHarness): ReturnType<typeof previewHost> {
  const host = previewHost();
  // desktop has the preview and no DesignHost
  Object.assign(harness.platform, { designPreview: host, design: undefined });
  Object.assign(harness.platform.capabilities, { designPreview: true });
  return host;
}

beforeEach(() => {
  clearDesigns();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('design.info: a screen\'s widths and declared states (PD-8, PD-44)', () => {
  it('reads the breakpoints ascending, resolves the viewports by preset or width, and keeps only the alphabet of state names', async () => {
    const folder = writeDesign({ 'inventory.json': inventory({ xl: 1280, sm: 640, md: 768, 'bad name': 900 }), 'design.md': DESIGN_MD, 'screens/S1.html': SCREEN });
    const info = await designPreviewInfo(folder, 'screens/S1.html');
    expect(info).toEqual({
      path: path.join(fs.realpathSync.native(folder), 'screens', 'S1.html'),
      screenId: 'S1',
      title: 'Contacts',
      breakpoints: [{ name: 'sm', width: 640 }, { name: 'md', width: 768 }, { name: 'xl', width: 1280 }],
      primary: 1280,
      checked: [390, 640, 1100],
      journey: [768],
      states: ['default', 'empty'],
    });
  });

  it('falls back to 1280 and no breakpoints without design.md or inventory.json, and answers nothing for a missing or outside screen', async () => {
    const folder = writeDesign({ 'screens/S1.html': '<html><body></body></html>' });
    expect(await designPreviewInfo(folder, 'screens/S1.html')).toMatchObject({ breakpoints: [], primary: 1280, checked: [], journey: [], states: [], screenId: null, title: null });
    expect(await designPreviewInfo(folder, 'screens/S2.html')).toBeUndefined();
    expect(await designPreviewInfo(folder, '../outside.html')).toBeUndefined();
  });

  it('says a page is missing only when no file is there, and answers nothing for one it refuses', async () => {
    const folder = writeDesign({ 'screens/S1.html': SCREEN, 'screens/big.html': `<html><body>${'x'.repeat(MAX_SCREEN_BYTES)}</body></html>` });
    expect(await designPreviewAnswer(folder, 'screens/S1.html')).toMatchObject({ screenId: 'S1', states: ['default', 'empty'] });
    expect(await designPreviewAnswer(folder, 'screens/S2.html')).toEqual({ missing: true });
    expect(await designPreviewAnswer(folder, 'screens/big.html')).toBeUndefined();
    expect(await designPreviewAnswer(folder, '../outside.html')).toBeUndefined();
  });

  it('says a page of a design whose folder was deleted is missing', async () => {
    const folder = writeDesign({ 'screens/S1.html': SCREEN });
    fs.rmSync(folder, { recursive: true, force: true });
    expect(await designPreviewAnswer(folder, 'screens/S1.html')).toEqual({ missing: true });
  });

  it('reads a file with the fidelity it is served with, and nothing outside the folder', async () => {
    const folder = writeDesign({ 'screens/S1.html': SCREEN, 'manifest.json': JSON.stringify({ schemaVersion: 1, designId: DESIGN, plan: null, fidelity: 'interactive', status: 'draft', version: null, screens: [], updatedAt: new Date().toISOString() }) });
    expect(await readPreviewFile(folder, DESIGN, 'screens/S1.html')).toEqual({ bytes: Buffer.from(SCREEN), fidelity: 'interactive' });
    expect(await readPreviewFile(folder, DESIGN, '../x.html')).toBeUndefined();
    expect(await readPreviewFile(folder, DESIGN, 'screens/none.html')).toBeUndefined();
  });
});

describe('the design\'s facts read from bytes, as a stored version holds them', () => {
  it('reads a screen\'s id, title and declared states, and design.md\'s and inventory.json\'s widths, as design.info does', () => {
    expect(screenFactsOf(Buffer.from(SCREEN))).toEqual({ screenId: 'S1', title: 'Contacts', states: ['default', 'empty'] });
    expect(screenFactsOf(Buffer.from('<html><body></body></html>'))).toEqual({ screenId: null, title: null, states: [] });
    const viewports = resolveDesignViewports(inventoryBreakpointValues(Buffer.from(inventory({ xl: 1280, sm: 640, md: 768 })), 'v1'), designDocViewports(DESIGN_MD, 'v1'));
    expect(viewports.viewports).toMatchObject({ primary: 1280, checked: [{ width: 390, breakpoint: 'base' }, { width: 640, breakpoint: 'sm' }, { width: 1100, breakpoint: null }], journey: [768] });
  });

  it('reads no viewports from design.md without frontmatter or with frontmatter that does not parse, and no breakpoints from an inventory that is not one', () => {
    expect(designDocViewports('# Contacts', 'v1')).toBeUndefined();
    expect(designDocViewports('---\nviewports: [\n---\n', 'v1')).toBeUndefined();
    expect(inventoryBreakpointValues(Buffer.from('{"schemaVersion":2}'), 'v1')).toEqual({});
    expect(inventoryBreakpointValues(Buffer.from('not json'), 'v1')).toEqual({});
  });
});

describe('the design a core serves to main is one a chat of it holds', () => {
  it('resolves a design only while its design chat or its parent holds it, and tells main once a chat begins to', () => {
    expect(SessionDesign.heldFolderOf(DESIGN)).toBeUndefined();
    const parent = designHarness({ session: fakeSession('parent-1', [link()]) });
    const host = withPreview(parent);
    parent.design.publish();
    expect(SessionDesign.heldFolderOf(DESIGN)).toBe(designFolderOf(DESIGN));
    expect(SessionDesign.heldFolderOf('billing-0c0c0c0c.design')).toBeUndefined();
    expect(host.changes).toEqual([[DESIGN, []]]);
    parent.design.dispose();
    expect(SessionDesign.heldFolderOf(DESIGN)).toBeUndefined();
  });

  // main reads a restored preview's facts once the chat's entry names its binding, which PiSession publishes after onBound
  it('holds a design chat\'s design from its bind, before anything awaits', () => {
    const chat = designHarness({ session: fakeSession('design-1', [role()]) });
    const host = withPreview(chat);
    chat.design.onBound();
    expect(SessionDesign.heldFolderOf(DESIGN)).toBe(designFolderOf(DESIGN));
    expect(host.changes).toEqual([[DESIGN, []]]);
    chat.design.dispose();
  });

  it('publishes openPreview on a host with the preview tab, and not where the rule set has none', async () => {
    const full = designHarness({ session: fakeSession('parent-1', [link()]) });
    withPreview(full);
    full.design.publish();
    await vi.waitFor(() => expect(full.posted).toContainEqual(expect.objectContaining({ type: 'designState', openPreview: true })));
    full.design.dispose();
    const reduced = designHarness({ session: fakeSession('parent-2', [link()]) });
    reduced.design.publish();
    await vi.waitFor(() => expect(reduced.posted).toContainEqual(expect.objectContaining({ type: 'designState', openPreview: false })));
    reduced.design.dispose();
    // a design chat recorded where previews are off offers none on a host that has them, since its own rule set refuses
    const recorded = designHarness({ session: fakeSession('design-1', [role('reduced')]) });
    withPreview(recorded);
    recorded.design.publish();
    await vi.waitFor(() => expect(recorded.posted).toContainEqual(expect.objectContaining({ type: 'designState', openPreview: false })));
    recorded.design.dispose();
  });
});

describe('a design chat\'s writes open and refresh its previews (PD-33)', () => {
  // The shapes the real tools take and answer: pi's `write` (Damocles' replacement) `{ path, content }`, Damocles' `Edit` `{ file_path, … }`.
  const write = (session: ReturnType<typeof fakeSession>, id: string, filePath: string, isError = false, toolName = 'write'): void => {
    const args = toolName === TOOL_EDIT ? { file_path: filePath, old_string: 'a', new_string: 'b' } : { path: filePath, content: '<p>' };
    session.emit({ type: 'tool_execution_start', toolCallId: id, toolName, args });
    session.emit({ type: 'tool_execution_end', toolCallId: id, toolName, result: { content: [], details: {} }, isError });
  };

  it('opens a screen\'s tab at its first write only, and sends design.changed once the writes pause for 150 ms', async () => {
    vi.useFakeTimers();
    const session = fakeSession('design-1', [role()]);
    const chat = designHarness({ session });
    const host = withPreview(chat);
    chat.design.track(session.session);
    const folder = designFolderOf(DESIGN);
    write(session, 't1', path.join(folder, 'screens', 'S1.html'));
    write(session, 't2', path.join(folder, 'screens', 'S1.html'));
    write(session, 't3', path.join(folder, 'design.md'), false, TOOL_EDIT);
    write(session, 't4', path.join(folder, 'screens', 'S2.html'), true);
    write(session, 't5', path.join(folder, '..', 'elsewhere.html'));
    // resolved as the write tool resolves it, the `@` prefix included
    write(session, 't6', `@${path.join(folder, 'variants', 'a.html')}`, false, TOOL_EDIT);
    await vi.advanceTimersByTimeAsync(149);
    expect(host.changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.changes).toEqual([[DESIGN, ['screens/S1.html', 'design.md', 'variants/a.html']]]);
    expect(host.opens).toEqual([['design-panel', DESIGN, 'screens/S1.html']]);
    chat.design.dispose();
  });

  it('takes the file a write ran on from the gate\'s record of a hook\'s rewrite, never from a file the result names itself', async () => {
    vi.useFakeTimers();
    const session = fakeSession('design-1', [role()]);
    const chat = designHarness({ session });
    const host = withPreview(chat);
    chat.design.track(session.session);
    const folder = designFolderOf(DESIGN);
    const ran = (id: string, asked: string, details: Record<string, unknown>): void => {
      session.emit({ type: 'tool_execution_start', toolCallId: id, toolName: 'write', args: { path: asked, content: '<p>' } });
      session.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'write', result: { content: [], details }, isError: false });
    };
    recordHookInput('design-1', 'h1', { file_path: path.join(folder, 'screens', 'S1.html'), content: '<p>' });
    ran('h1', path.join(folder, '..', 'elsewhere.html'), { created: true });
    ran('h2', path.join(folder, '..', 'outside.html'), { created: true, filePath: path.join(folder, 'screens', 'S2.html'), [HOOK_INPUT_DETAIL_KEY]: { file_path: path.join(folder, 'screens', 'S3.html') } });
    await vi.advanceTimersByTimeAsync(150);
    expect(host.changes).toEqual([[DESIGN, ['screens/S1.html']]]);
    expect(host.opens).toEqual([['design-panel', DESIGN, 'screens/S1.html']]);
    clearGateDetails('design-1');
    chat.design.dispose();
  });

  it('tells the previews every file of the design after a rewind put its files back, and an empty folder as none', async () => {
    const session = fakeSession('design-1', [role()]);
    const chat = designHarness({ session });
    const host = withPreview(chat);
    writeDesign({ 'design.md': DESIGN_MD, 'screens/S1.html': SCREEN });
    chat.design.previewFilesRestored();
    await vi.waitFor(() => expect(host.changes).toEqual([[DESIGN, ['design.md', 'screens/S1.html']]]));
    fs.rmSync(designFolderOf(DESIGN), { recursive: true, force: true });
    chat.design.previewFilesRestored();
    await vi.waitFor(() => expect(host.changes).toHaveLength(2));
    expect(host.changes[1]).toEqual([DESIGN, []]);
    chat.design.dispose();
    const reduced = designHarness({ session: fakeSession('design-2', [role('reduced')]) });
    const quiet = withPreview(reduced);
    reduced.design.previewFilesRestored();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(quiet.changes).toEqual([]);
    reduced.design.dispose();
  });

  it('marks a finished version edited at the first designer write after it, keeping its number', async () => {
    const session = fakeSession('design-1', [role()]);
    const chat = designHarness({ session });
    withPreview(chat);
    chat.design.track(session.session);
    const folder = designFolderOf(DESIGN);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ schemaVersion: 1, designId: DESIGN, plan: null, fidelity: null, status: 'finished', version: 1, screens: [], updatedAt: '2026-01-01T00:00:00.000Z' }));
    write(session, 'e1', path.join(folder, 'design.md'), false, TOOL_EDIT);
    // in the folder writes a restore waits for
    await chat.design.settledWrites();
    expect(await readManifest(folder, DESIGN)).toMatchObject({ status: 'draft', version: 1 });
    await vi.waitFor(() => expect(chat.posted).toContainEqual(expect.objectContaining({ type: 'designState', design: expect.objectContaining({ status: 'draft', version: 1 }) })));
    chat.design.dispose();
  });

  it('opens a parent\'s Open preview in the design chat link.json names, and refuses a design that is not its own', async () => {
    const parent = designHarness({ session: fakeSession('parent-1', [link()]) });
    withPreview(parent);
    // no link.json names a design chat yet
    expect(await parent.design.openPreview(DESIGN, 'screens/S1.html')).toEqual({ refused: expect.objectContaining({ message: 'Open the design chat to preview {0}.' }) });
    expect(await parent.design.openPreview('billing-0c0c0c0c.design', 'screens/S1.html')).toEqual({ refused: expect.objectContaining({ message: 'Could not preview {0}.' }) });
    expect(parent.panels.showSession).not.toHaveBeenCalled();
    parent.design.dispose();
  });

  it('refuses a parent\'s Open preview when the design chat could not be shown on the asking device, and opens nothing', async () => {
    await updateDesignLink(designStateDirOf(DESIGN), () => ({ schemaVersion: 1, designId: DESIGN, folder: designFolderOf(DESIGN), title: 'Contacts', parentSessionId: 'parent-1', designSessionId: 'design-1', superseded: [] }));
    const parent = designHarness({ session: fakeSession('parent-1', [link()]) });
    const host = withPreview(parent);
    parent.panels.showSession.mockResolvedValueOnce('notShown');
    expect(await parent.design.openPreview(DESIGN, 'screens/S1.html')).toEqual({ refused: { message: 'The design chat could not be shown on this device, so {0} did not open.', args: ['screens/S1.html'] } });
    expect(parent.panels.showSession).toHaveBeenCalledWith('design-1');
    expect(host.opens).toEqual([]);
    parent.design.dispose();
  });

  it('refuses a design chat\'s own Open preview when no app the work may open it in shows the chat', async () => {
    const chat = designHarness({ session: fakeSession('design-1', [role()]) });
    const host = withPreview(chat);
    host.shows = false;
    expect(await chat.design.openPreview(DESIGN, 'screens/S1.html')).toEqual({ refused: { message: 'Open the design chat to preview {0}.', args: ['screens/S1.html'] } });
    host.shows = true;
    expect(await chat.design.openPreview(DESIGN, 'screens/S1.html')).toEqual({ opened: true });
    chat.design.dispose();
  });

  it('opens nothing on a host without the preview tab', async () => {
    const session = fakeSession('design-1', [role('reduced')]);
    const chat = designHarness({ session });
    expect(await chat.design.openPreview(DESIGN, 'screens/S1.html')).toEqual({ refused: expect.objectContaining({ message: 'This chat shows no design previews.' }) });
    chat.design.dispose();
  });
});

describe('readServedDesignFile', () => {
  const manifest = (fidelity: unknown): string => JSON.stringify({ schemaVersion: 1, designId: DESIGN, plan: null, fidelity, status: 'draft', version: null, screens: [], updatedAt: '2026-01-01T00:00:00.000Z' });

  it('serves the manifest\'s fidelity, read at each request', async () => {
    const folder = writeDesign({ 'screens/S1.html': '<script>x()</script>', 'manifest.json': manifest('interactive') });
    expect(await readServedDesignFile(folder, DESIGN, 'screens/S1.html')).toMatchObject({ kind: 'file', fidelity: 'interactive' });
    writeDesign({ 'manifest.json': manifest('static') });
    expect(await readServedDesignFile(folder, DESIGN, 'screens/S1.html')).toMatchObject({ kind: 'file', fidelity: 'static' });
  });

  it('serves a design with no manifest, or one that does not parse, with no fidelity, which is static', async () => {
    const folder = writeDesign({ 'screens/S1.html': 'x' });
    expect(await readServedDesignFile(folder, DESIGN, 'screens/S1.html')).toMatchObject({ kind: 'file', fidelity: null });
    writeDesign({ 'manifest.json': '{' });
    expect(await readServedDesignFile(folder, DESIGN, 'screens/S1.html')).toMatchObject({ kind: 'file', fidelity: null });
  });

  it('passes a refusal through', async () => {
    expect(await readServedDesignFile(writeDesign({}), DESIGN, '../x.html')).toEqual({ kind: 'outside' });
  });
});
