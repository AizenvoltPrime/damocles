import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DRAFT_BLOB_DIR, DRAFT_DIR, DraftStore, draftFileName } from '../draft-store';
import { DRAFT_VERSION, emptyDraft, storedElements, storedImages, type StoredDraft } from '../draft-parts';
import { MAX_HELD_PROMPT_CHARS } from '../panel-state-store';
import { flushAcrossHeldRename } from '../../../__mocks__/held-rename';
import { classifyControlPath } from '../../../__mocks__/control-file-probes';
import { installFakePlatform } from '../../../__mocks__/fake-platform';
import { initPiLoader } from '../../../core/pi-session/pi-loader';

// This computer as a fixed table, so no classification here asks Windows for its names or shares.
vi.mock('../../../core/mapped-drives', (importOriginal) => import('../../../__mocks__/mapped-drives').then((mock) => mock.withComputer(importOriginal)));

let dir: string;
let lines: string[];

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-drafts-')));
  lines = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const draft = (overrides: Partial<StoredDraft> = {}): StoredDraft => ({ ...emptyDraft('local', SESSION, 'local:/p'), text: 'half a thought', ...overrides });
const fileOf = (authority: string, chatKey: string): string => path.join(dir, DRAFT_DIR, draftFileName(authority, chatKey));
const blobDir = (): string => path.join(dir, DRAFT_DIR, DRAFT_BLOB_DIR);
const blobsOnDisk = (): string[] => (fs.existsSync(blobDir()) ? fs.readdirSync(blobDir()).sort() : []);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG = '/9j/4AAQSkZJRgABAQ==';
const image = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }) as const;
const ELEMENT = { id: 'el-1', selector: 'button.save', tagName: 'button', attributes: { class: 'save' }, outerHTML: '<button class="save">Save</button>', computedStyles: { color: 'red' }, boundingBox: { x: 1, y: 2, width: 3, height: 4 }, elementScreenshot: JPEG, consoleMessages: [], networkErrors: [] };
const blobFolder = (file: unknown): string => path.basename(path.dirname(String(file)));

describe('the draft store', () => {
  it('names a file by the hash of its authority and chat, never by the raw id', () => {
    expect(draftFileName('local', SESSION)).toBe(`${createHash('sha256').update(`local\n${SESSION}`).digest('hex')}.json`);
    expect(draftFileName('ssh-remote+box', `new:${SESSION}`)).not.toContain(SESSION);
  });

  it('writes a draft a second after its last change', async () => {
    vi.useFakeTimers();
    const store = new DraftStore(dir, (line) => lines.push(line));
    store.changed(draft({ text: 'first' }));
    vi.advanceTimersByTime(900);
    store.changed(draft({ text: 'second' }));
    vi.advanceTimersByTime(900);
    expect(fs.existsSync(fileOf('local', SESSION))).toBe(false);
    vi.advanceTimersByTime(200);
    vi.useRealTimers();
    await store.flush();
    expect(await store.list()).toEqual([draft({ text: 'second' })]);
  });

  it('writes pending drafts at once on flush, one chat or all, and leaves no temp file behind', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 60_000);
    store.changed(draft());
    store.changed(draft({ chatKey: `new:${SESSION}` }));
    await store.flush('local', SESSION);
    expect(fs.readdirSync(path.join(dir, DRAFT_DIR))).toEqual([draftFileName('local', SESSION)]);
    await store.flush();
    expect(fs.readdirSync(path.join(dir, DRAFT_DIR)).sort()).toEqual([draftFileName('local', SESSION), draftFileName('local', `new:${SESSION}`)].sort());
  });

  it('removes a draft after any write still in flight', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    store.changed(draft());
    await store.flush();
    store.changed(draft({ text: 'later' }));
    store.remove('local', SESSION);
    await store.flush();
    expect(fs.existsSync(fileOf('local', SESSION))).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('flush waits for a write in flight and for a removal queued while it waits', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const onDisk = await flushAcrossHeldRename(fileOf('local', SESSION), {
      first: () => store.changed(draft(), true),
      flush: () => store.flush(),
      second: () => store.remove('local', SESSION),
      onDisk: () => fs.existsSync(fileOf('local', SESSION)),
    });
    expect(onDisk).toBe(false);
  });

  it('retries a rename Windows refuses while another process has the draft open', async () => {
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const rename = fs.promises.rename.bind(fs.promises);
      const spy = vi.spyOn(fs.promises, 'rename')
        .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
        .mockImplementation(rename);
      const store = new DraftStore(dir, (line) => lines.push(line), 0);
      store.changed(draft(), true);
      await store.flush();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await store.list()).toEqual([draft()]);
      expect(lines).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true });
    }
  });

  it('drops a temp file a crash left, and logs and ignores a malformed draft, one filed under another chat\'s name, and one past the bound', async () => {
    const folder = path.join(dir, DRAFT_DIR);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, `${draftFileName('local', SESSION)}.abc123.tmp`), '{"torn');
    fs.writeFileSync(fileOf('local', SESSION), '{"version":1}');
    fs.writeFileSync(fileOf('local', 'other'), JSON.stringify({ version: DRAFT_VERSION, ...draft() }));
    fs.writeFileSync(fileOf('local', 'huge'), JSON.stringify({ version: DRAFT_VERSION, ...draft({ chatKey: 'huge', text: 'x'.repeat(MAX_HELD_PROMPT_CHARS) }) }));
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
    const store = new DraftStore(dir, (line) => lines.push(line));
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(folder).some((name) => name.endsWith('.tmp'))).toBe(false);
    expect(lines.sort()).toEqual([
      `[drafts] ignoring malformed ${draftFileName('local', 'huge')}`,
      `[drafts] ignoring malformed ${draftFileName('local', 'other')}`,
      `[drafts] ignoring malformed ${draftFileName('local', SESSION)}`,
    ].sort());
    expect(lines.join('\n')).not.toContain('half a thought');
  });

  it('keeps images and element screenshots in blobs the record names, and serves them back with its picks and core attachments', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const images = storedImages([image(PNG), { ...image(JPEG), origin: 'designPreview' }]);
    const elements = storedElements([ELEMENT, { ...ELEMENT, id: 'el-2', elementScreenshot: '' }]);
    store.keepBlobs(images.blobs);
    store.keepBlobs(elements.blobs);
    const kept = draft({
      images: images.value,
      elements: elements.value,
      pending: [{ kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'pwsh', text: 'out', omittedLines: 0 }],
      refused: [{ kind: 'mcpResource', server: 'docs', uri: 'docs://a', name: 'a', serverId: 'mcp1/docs' }],
    });
    store.changed(kept);
    await store.flush();
    expect(fs.readFileSync(fileOf('local', SESSION), 'utf8')).not.toMatch(/iVBOR|\/9j\//);
    // the screenshot is the JPEG image's data too, so one blob holds both
    expect(blobsOnDisk()).toEqual([...images.blobs.keys()].sort());
    const next = new DraftStore(dir, (line) => lines.push(line), 0);
    expect(await next.list()).toEqual([kept]);
    expect(await next.page(kept)).toEqual({
      record: { text: 'half a thought', images: [image(PNG), { ...image(JPEG), origin: 'designPreview' }], elements: [ELEMENT, { ...ELEMENT, id: 'el-2', elementScreenshot: '' }] },
      missing: 0,
    });
  });

  it('writes the blobs a record names before the record', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const rename = fs.promises.rename.bind(fs.promises);
    const order: string[] = [];
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      order.push(blobFolder(to));
      return rename(from, to);
    });
    const images = storedImages([image(PNG)]);
    store.keepBlobs(images.blobs);
    store.changed(draft({ images: images.value }), true);
    await store.flush();
    expect(order).toEqual([DRAFT_BLOB_DIR, DRAFT_DIR]);
  });

  it('keeps a record pending while a blob it names is not on disk, and writes both at the next flush', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const rename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (blobFolder(to) === DRAFT_BLOB_DIR) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    const images = storedImages([image(PNG)]);
    store.keepBlobs(images.blobs);
    store.changed(draft({ images: images.value }), true);
    expect(await store.flush('local', SESSION)).toBe(false);
    expect(fs.existsSync(fileOf('local', SESSION))).toBe(false);
    vi.restoreAllMocks();
    expect(await store.flush('local', SESSION)).toBe(true);
    expect(blobsOnDisk()).toEqual([...images.blobs.keys()]);
    expect(await new DraftStore(dir, (line) => lines.push(line), 0).list()).toEqual([draft({ images: images.value })]);
  });

  it('rewrites only the record when the text changes beside an unchanged image', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const images = storedImages([image(PNG)]);
    store.keepBlobs(images.blobs);
    store.changed(draft({ images: images.value }));
    await store.flush();
    const open = vi.spyOn(fs.promises, 'open');
    const again = storedImages([image(PNG)]);
    store.keepBlobs(again.blobs);
    store.changed(draft({ text: 'typed on', images: again.value }));
    await store.flush();
    expect(open.mock.calls.map(([file]) => blobFolder(file))).toEqual([DRAFT_DIR]);
  });

  it('removes at listing the blobs no listed record names', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const kept = storedImages([image(PNG)]);
    store.keepBlobs(kept.blobs);
    store.keepBlobs(storedImages([image(JPEG)]).blobs);
    store.changed(draft({ images: kept.value }));
    await store.flush();
    expect(blobsOnDisk()).toHaveLength(2);
    const next = new DraftStore(dir, (line) => lines.push(line), 0);
    expect(await next.list()).toEqual([draft({ images: kept.value })]);
    await next.flush();
    expect(blobsOnDisk()).toEqual([...kept.blobs.keys()]);
  });

  it('removes no blob and overwrites no record when a record could not be read', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const images = storedImages([image(PNG)]);
    store.keepBlobs(images.blobs);
    store.changed(draft({ images: images.value }));
    await store.flush();
    const read = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: fs.PathLike, options: unknown) => (path.basename(String(file)) === draftFileName('local', SESSION) ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : read(file, options as BufferEncoding))) as typeof fs.promises.readFile);
    const next = new DraftStore(dir, (line) => lines.push(line), 0);
    expect(await next.list()).toEqual([]);
    vi.restoreAllMocks();
    next.changed(draft({ text: 'would overwrite' }));
    expect(await next.flush('local', SESSION)).toBe(false);
    await next.flush();
    expect(blobsOnDisk()).toEqual([...images.blobs.keys()]);
    expect((await new DraftStore(dir, (line) => lines.push(line), 0).list())[0]?.text).toBe('half a thought');
  });

  it('leaves out an image or a screenshot whose blob is missing, and counts it', async () => {
    const store = new DraftStore(dir, (line) => lines.push(line), 0);
    const images = storedImages([image(PNG), image(`${PNG}B`)]);
    const elements = storedElements([{ ...ELEMENT, elementScreenshot: `${JPEG}C` }]);
    store.keepBlobs(images.blobs);
    store.keepBlobs(elements.blobs);
    store.changed(draft({ images: images.value, elements: elements.value }));
    await store.flush();
    fs.rmSync(path.join(blobDir(), images.value[0]?.blob ?? ''));
    fs.rmSync(path.join(blobDir(), elements.value[0]?.screenshot?.blob ?? ''));
    const next = new DraftStore(dir, (line) => lines.push(line), 0);
    const [listed] = await next.list();
    expect(await next.page(listed ?? draft())).toEqual({ record: { text: 'half a thought', images: [image(`${PNG}B`)], elements: [{ ...ELEMENT, elementScreenshot: '' }] }, missing: 2 });
  });

  it('ignores a record in the shape that held its images inline, as malformed', async () => {
    fs.mkdirSync(path.join(dir, DRAFT_DIR));
    fs.writeFileSync(fileOf('local', SESSION), JSON.stringify({ version: 1, ...draft(), images: [image(PNG)] }));
    expect(await new DraftStore(dir, (line) => lines.push(line)).list()).toEqual([]);
    expect(lines).toEqual([`[drafts] ignoring malformed ${draftFileName('local', SESSION)}`]);
  });
});

describe('the drafts folder', () => {
  const userData = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dm-drafts-userdata-')));
  beforeAll(async () => {
    await initPiLoader();
  });
  afterAll(() => fs.rmSync(userData, { recursive: true, force: true }));

  it('is a control file of the desktop userData, which no agent tool reads', async () => {
    installFakePlatform({ privateData: { folder: userData, logs: path.join(userData, 'logs') } });
    expect(await classifyControlPath(path.join(userData, DRAFT_DIR, draftFileName('local', SESSION)), os.tmpdir())).toMatchObject({ class: 'credential' });
  });
});
