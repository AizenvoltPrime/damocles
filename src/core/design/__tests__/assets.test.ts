import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVsCodeFileConfinement } from '../../../vscode/platform/file-confinement';
import { assetExtensionsOf, AssetRefusedError, fileAsset, MAX_ASSET_BYTES, projectAsset, readAssetSource, sniffAsset, storeAsset, urlAsset, type AssetBytes, type StoredAsset } from '../assets';
import { servedContentType } from '../../page-folders/serve-policy';
import { confinedProjectPath, ProjectFiles } from '../citations';
import { resolveReadPath, resolveToCwd } from '../../pi-session/tools/search-tools';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn(async (_host: string, _options: unknown) => [{ address: '93.184.215.14', family: 4 }]) }));
vi.mock('node:dns/promises', async (importOriginal) => ({ ...await importOriginal<typeof import('node:dns/promises')>(), lookup }));
vi.mock('undici', async (importOriginal) => (await import('../../pi-session/web-access/__tests__/support/undici-through-global-fetch')).undiciThroughGlobalFetch(await importOriginal()));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  lookup.mockClear();
});
function tempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
// What ImportAsset reports of a copy: the source read, then stored into `folder`'s assets/.
async function copied(folder: string, read: Promise<AssetBytes>): Promise<Omit<StoredAsset, 'written'>> {
  const { written: _written, ...details } = await storeAsset(folder, await read);
  return details;
}
const copyProject = (files: ProjectFilesOf, file: string, folder: string) => copied(folder, projectAsset(files(file), file));
const copyFile = (file: string, cwd: string, folder: string) => copied(folder, fileAsset(file, cwd));
const copyUrl = (url: string, folder: string, signal: AbortSignal, hostRefused: (url: string) => boolean) => copied(folder, urlAsset(url, signal, hostRefused));

// the project files of a call that names `file`, as the permission check judged it
type ProjectFilesOf = (file: string) => ProjectFiles;

function setUp(): { project: string; folder: string; files: ProjectFilesOf } {
  const project = tempDir('design-assets-project-');
  const files = (file: string): ProjectFiles => new ProjectFiles(project, createVsCodeFileConfinement(), [confinedProjectPath(file, project) ?? []].flat());
  return { project, folder: tempDir('design-assets-folder-'), files };
}

describe('ImportAsset (PD-46)', () => {
  it('copies a project font or image into assets/, reusing an identical copy and numbering a different one', async () => {
    const { project, folder, files } = setUp();
    fs.mkdirSync(path.join(project, 'img'));
    fs.writeFileSync(path.join(project, 'img', 'logo.png'), 'png-1');
    fs.mkdirSync(path.join(project, 'other'));
    fs.writeFileSync(path.join(project, 'other', 'logo.png'), 'png-2');
    expect(await copyProject(files, 'img/logo.png', folder)).toEqual({ asset: 'assets/logo.png', bytes: 5, source: 'img/logo.png' });
    expect(await copyProject(files, 'img\\logo.png', folder)).toEqual({ asset: 'assets/logo.png', bytes: 5, source: 'img\\logo.png' });
    expect(await copyProject(files, 'other/logo.png', folder)).toEqual({ asset: 'assets/logo-2.png', bytes: 5, source: 'other/logo.png' });
    expect(fs.readFileSync(path.join(folder, 'assets', 'logo-2.png'), 'utf8')).toBe('png-2');
  });

  it('refuses a path outside the working folder, a missing file, a type it does not copy and a folder', async () => {
    const { project, folder, files } = setUp();
    fs.writeFileSync(path.join(project, 'run.sh'), 'x');
    fs.mkdirSync(path.join(project, 'dir.png'));
    for (const [file, reason] of [['../x.png', /does not exist|outside/], [path.join(project, 'a.png'), /not a path relative/], ['missing.png', /does not exist/], ['run.sh', /not a font or image/], ['dir.png', /not a regular file|could not be read/]] as const) {
      const refused = copyProject(files, file, folder);
      await expect(refused).rejects.toBeInstanceOf(AssetRefusedError);
      await expect(refused).rejects.toThrow(reason);
    }
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('refuses a file past 5 MiB and a hard link', async () => {
    const { project, folder, files } = setUp();
    fs.writeFileSync(path.join(project, 'big.png'), Buffer.alloc(MAX_ASSET_BYTES + 1));
    await expect(copyProject(files, 'big.png', folder)).rejects.toThrow(/larger than 5 MiB/);
    fs.writeFileSync(path.join(project, 'a.png'), 'x');
    fs.linkSync(path.join(project, 'a.png'), path.join(project, 'b.png'));
    await expect(copyProject(files, 'b.png', folder)).rejects.toThrow(/more than one hard link/);
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest of a jpeg')]);
// an ISO BMFF ftyp box of 28 bytes: major brand avif, minor version 0, compatible brands avif, mif1, miaf
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 28]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('avifmif1miaf'), Buffer.from('meta and pixels')]);
const HTML = Buffer.from('<!doctype html><html><body>Not found</body></html>');

/** A fetch whose every answer is `answer(url)`, recording each URL asked. */
function stubFetch(answer: (url: string) => Response): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    asked.push(url);
    return answer(url);
  }));
  return asked;
}

describe('ImportAsset\'s content sniffing (D101)', () => {
  it('names each type it copies by its magic bytes, and SVG only as XML with an <svg> root', () => {
    expect(sniffAsset(PNG)).toBe('png');
    expect(sniffAsset(JPEG)).toBe('jpeg');
    expect(sniffAsset(AVIF)).toBe('avif');
    expect(sniffAsset(Buffer.from('GIF89a......'))).toBe('gif');
    expect(sniffAsset(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('webp');
    expect(sniffAsset(Buffer.from([0, 0, 1, 0, 1, 0, 16, 16]))).toBe('ico');
    expect(sniffAsset(Buffer.from('wOFF\0\x01\0\0'))).toBe('woff');
    expect(sniffAsset(Buffer.from('wOF2\0\x01\0\0'))).toBe('woff2');
    expect(sniffAsset(Buffer.from([0, 1, 0, 0, 0, 12]))).toBe('sfnt');
    expect(sniffAsset(Buffer.from('OTTO\0\x0c'))).toBe('sfnt');
    expect(sniffAsset(Buffer.from('\ufeff<?xml version="1.0"?>\n<!-- logo -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('svg');
    for (const other of [HTML, Buffer.from('<html><svg></svg></html>'), Buffer.from('<svgx/>'), Buffer.from([0, 0, 2, 0, 1, 0]), Buffer.from([0, 0, 1, 0, 0, 0]), Buffer.from([0xc3, 0x28, 0x3c, 0x73, 0x76, 0x67]), Buffer.alloc(0)]) {
      expect(sniffAsset(other), other.toString('latin1')).toBeUndefined();
    }
  });
});

describe('ImportAsset from a URL (D101)', () => {
  const signal = new AbortController().signal;
  const none = (): boolean => false;

  it('imports an AVIF over https, naming the source, and gives a URL with no extension the sniffed one', async () => {
    const folder = tempDir('design-assets-folder-');
    const asked = stubFetch((url) => new Response(url.endsWith('.avif') ? AVIF : JPEG, { status: 200 }));
    expect(await copyUrl('https://images.example.com/photos/wallpaper.avif', folder, signal, none)).toEqual({ asset: 'assets/wallpaper.avif', bytes: AVIF.length, source: 'https://images.example.com/photos/wallpaper.avif' });
    expect(fs.readFileSync(path.join(folder, 'assets', 'wallpaper.avif')).equals(AVIF)).toBe(true);
    expect((await copyUrl('https://images.example.com/photo-123?fm=jpg&w=1200', folder, signal, none)).asset).toBe('assets/photo-123.jpg');
    expect(asked).toEqual(['https://images.example.com/photos/wallpaper.avif', 'https://images.example.com/photo-123?fm=jpg&w=1200']);
    expect(lookup).toHaveBeenCalledWith('images.example.com', { all: true, family: 0 });
  });

  it('refuses a .png URL that serves HTML, and a .jpg URL that serves a PNG, writing nothing', async () => {
    const folder = tempDir('design-assets-folder-');
    stubFetch((url) => new Response(url.endsWith('.png') ? HTML : PNG, { status: 200 }));
    await expect(copyUrl('https://example.com/logo.png', folder, signal, none)).rejects.toThrow(/holds no font or image ImportAsset copies/);
    await expect(copyUrl('https://example.com/logo.jpg', folder, signal, none)).rejects.toThrow(/is named \.jpg but holds a PNG file/);
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('refuses a private-network address through the SSRF guard, as a literal, by DNS and after a redirect, before any request reaches it', async () => {
    const folder = tempDir('design-assets-folder-');
    const asked = stubFetch(() => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/admin.png' } }));
    await expect(copyUrl('https://192.168.1.10/a.png', folder, signal, none)).rejects.toThrow(/Blocked private address/);
    lookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(copyUrl('https://intranet.example.com/a.png', folder, signal, none)).rejects.toThrow(/Blocked private address: intranet\.example\.com/);
    await expect(copyUrl('https://example.com/a.png', folder, signal, none)).rejects.toThrow(/Blocked private address: 127\.0\.0\.1/);
    expect(asked).toEqual(['https://example.com/a.png']);
  });

  it('refuses a redirect to http before it reaches the http address', async () => {
    const folder = tempDir('design-assets-folder-');
    const asked = stubFetch(() => new Response(null, { status: 302, headers: { location: 'http://cdn.example.com/a.png' } }));
    await expect(copyUrl('https://example.com/a.png', folder, signal, none)).rejects.toThrow(/Blocked URL scheme: http: \(only https is fetched\)/);
    expect(asked).toEqual(['https://example.com/a.png']);
  });

  it('refuses http, a URL that does not parse, an error status and a body past 5 MiB', async () => {
    const folder = tempDir('design-assets-folder-');
    stubFetch((url) => (url.includes('missing') ? new Response('gone', { status: 404 }) : new Response(Buffer.alloc(MAX_ASSET_BYTES + 1), { status: 200 })));
    await expect(copyUrl('http://example.com/a.png', folder, signal, none)).rejects.toThrow(/not an https URL/);
    await expect(copyUrl('example.com/a.png', folder, signal, none)).rejects.toThrow(/not a URL/);
    await expect(copyUrl('https://example.com/missing.png', folder, signal, none)).rejects.toThrow(/answered HTTP 404/);
    await expect(copyUrl('https://example.com/huge.png', folder, signal, none)).rejects.toThrow(/Response too large/);
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('refuses an SSRF block and a timeout as ImportAsset refusals, while a user abort stays an abort', async () => {
    const folder = tempDir('design-assets-folder-');
    stubFetch(() => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/admin.png' } }));
    await expect(copyUrl('https://example.com/a.png', folder, signal, none)).rejects.toBeInstanceOf(AssetRefusedError);
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      init.signal!.throwIfAborted();
      return new Response(PNG, { status: 200 });
    }));
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort(new DOMException('timed out', 'TimeoutError')));
    try {
      const timedOut = copyUrl('https://example.com/a.png', folder, signal, none);
      await expect(timedOut).rejects.toBeInstanceOf(AssetRefusedError);
      await expect(timedOut).rejects.toThrow('https://example.com/a.png did not answer within 30 seconds');
    } finally {
      timeout.mockRestore();
    }
    const stop = new AbortController();
    stop.abort();
    const aborted = copyUrl('https://example.com/a.png', folder, stop.signal, none);
    await expect(aborted).rejects.not.toBeInstanceOf(AssetRefusedError);
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('stops at a redirect to a host a WebFetch rule covers and names it, and follows one on the named host', async () => {
    const folder = tempDir('design-assets-folder-');
    const refused = (url: string): boolean => ['tracker.org', 'example.com'].includes(new URL(url).hostname);
    const asked = stubFetch((url) => (url.endsWith('/away.png') ? new Response(null, { status: 302, headers: { location: 'https://tracker.org/a.png' } })
      : url.endsWith('/moved.png') ? new Response(null, { status: 301, headers: { location: '/a.png' } }) : new Response(PNG, { status: 200 })));
    const stopped = copyUrl('https://example.com/away.png', folder, signal, refused);
    await expect(stopped).rejects.toBeInstanceOf(AssetRefusedError);
    await expect(stopped).rejects.toThrow('https://example.com/away.png redirects to https://tracker.org/a.png, whose host a WebFetch rule');
    expect((await copyUrl('https://example.com/moved.png', folder, signal, refused)).asset).toBe('assets/moved.png');
    expect(asked).toEqual(['https://example.com/away.png', 'https://example.com/moved.png', 'https://example.com/a.png']);
  });

  it('saves a JPEG as .jpg from a URL, a file and a project path, and names the saved file', async () => {
    const folder = tempDir('design-assets-folder-');
    stubFetch(() => new Response(JPEG, { status: 200 }));
    expect(await copyUrl('https://example.com/photo.jpeg', folder, signal, none)).toEqual({ asset: 'assets/photo.jpg', bytes: JPEG.length, source: 'https://example.com/photo.jpeg' });
    const photos = tempDir('design-assets-photos-');
    fs.writeFileSync(path.join(photos, 'scan.JPEG'), JPEG);
    expect((await copyFile(path.join(photos, 'scan.JPEG'), photos, folder)).asset).toBe('assets/scan.jpg');
    const { project, files } = setUp();
    fs.writeFileSync(path.join(project, 'hero.jpeg'), JPEG);
    expect((await copyProject(files, 'hero.jpeg', folder)).asset).toBe('assets/hero.jpg');
    expect(fs.readdirSync(path.join(folder, 'assets')).sort()).toEqual(['hero.jpg', 'photo.jpg', 'scan.jpg']);
  });
});

describe('ImportAsset from a file outside the project (D101)', () => {
  it('copies the file a Read of the same name opens, naming the source as written', async () => {
    const folder = tempDir('design-assets-folder-');
    const photos = tempDir('design-assets-photos-');
    const wallpaper = path.join(photos, 'Wall paper.avif');
    fs.writeFileSync(wallpaper, AVIF);
    expect(await copyFile(wallpaper, photos, folder)).toEqual({ asset: 'assets/Wall-paper.avif', bytes: AVIF.length, source: wallpaper });
    fs.writeFileSync(path.join(photos, 'scan'), JPEG);
    expect((await copyFile(path.join(photos, 'scan'), photos, folder)).asset).toBe('assets/scan.jpg');
    // Read maps a no-break space to a plain one, takes file:// URLs and resolves a relative name against the chat's folder.
    for (const spelled of [path.join(photos, 'Wall\u00a0paper.avif'), pathToFileURL(wallpaper).href, 'Wall paper.avif']) {
      expect(resolveReadPath(resolveToCwd(spelled, photos), fs.existsSync), spelled).toBe(wallpaper);
      expect((await copyFile(spelled, photos, folder)).asset, spelled).toBe('assets/Wall-paper.avif');
    }
  });

  it.runIf(process.platform === 'win32')('reads a /c/... spelling as the drive path a Read rule judges on Windows', async () => {
    const folder = tempDir('design-assets-folder-');
    const photos = tempDir('design-assets-photos-');
    const wallpaper = path.join(photos, 'wallpaper.avif');
    fs.writeFileSync(wallpaper, AVIF);
    const msys = `/${wallpaper[0]!.toLowerCase()}${wallpaper.slice(2).split(path.sep).join('/')}`;
    expect(resolveReadPath(resolveToCwd(msys, photos), fs.existsSync)).toBe(wallpaper);
    expect((await copyFile(msys, photos, folder)).asset).toBe('assets/wallpaper.avif');
  });

  it('refuses a missing file, a hard link, a file past 5 MiB, a folder and bytes its name does not say', async () => {
    const folder = tempDir('design-assets-folder-');
    const photos = tempDir('design-assets-photos-');
    fs.writeFileSync(path.join(photos, 'a.png'), PNG);
    fs.linkSync(path.join(photos, 'a.png'), path.join(photos, 'b.png'));
    fs.writeFileSync(path.join(photos, 'big.png'), Buffer.concat([PNG, Buffer.alloc(MAX_ASSET_BYTES)]));
    fs.writeFileSync(path.join(photos, 'page.png'), HTML);
    for (const [file, reason] of [
      [path.join(photos, 'missing.png'), /does not exist/], [path.join(photos, 'b.png'), /more than one hard link/],
      [path.join(photos, 'big.png'), /larger than 5 MiB/], [path.join(photos, 'page.png'), /holds no font or image/], [photos, /not a regular file/],
    ] as const) {
      const refused = copyFile(file, photos, folder);
      await expect(refused, file).rejects.toBeInstanceOf(AssetRefusedError);
      await expect(refused, file).rejects.toThrow(reason);
    }
    expect(fs.existsSync(path.join(folder, 'assets'))).toBe(false);
  });

  it('follows a symbolic link as Read does, the gate having judged where it leads, and still refuses a hard-linked target', async () => {
    const folder = tempDir('design-assets-folder-');
    const photos = tempDir('design-assets-photos-');
    fs.writeFileSync(path.join(photos, 'real.png'), PNG);
    fs.writeFileSync(path.join(photos, 'shared.png'), PNG);
    fs.linkSync(path.join(photos, 'shared.png'), path.join(photos, 'other-name.png'));
    try {
      fs.symlinkSync(path.join(photos, 'real.png'), path.join(photos, 'link.png'), 'file');
      fs.symlinkSync(path.join(photos, 'shared.png'), path.join(photos, 'to-shared.png'), 'file');
    } catch (err) {
      // a file symlink on Windows needs Developer Mode or an elevated shell
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    expect(await copyFile(path.join(photos, 'link.png'), photos, folder)).toEqual({ asset: 'assets/link.png', bytes: PNG.length, source: path.join(photos, 'link.png') });
    await expect(copyFile(path.join(photos, 'to-shared.png'), photos, folder)).rejects.toThrow(/more than one hard link/);
  });
});

// a WebAssembly module: the magic bytes, version 1, then an empty type section
const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00]);
const LIBRARIES: Readonly<Record<string, Buffer>> = {
  'chart.umd.min.js': Buffer.from('!function(){"use strict";window.Chart={label:"résumé"}}();\n'),
  'module.mjs': Buffer.from('export const answer = 42;\n'),
  'chart.css': Buffer.from('.chart{color:#222}\n'),
  'data.json': Buffer.from('{"ok":true}\n'),
};

describe('the types ImportAsset copies', () => {
  it('are each stored under a name the page is served, a library as a script, a stylesheet or JSON', async () => {
    const folder = tempDir('design-assets-served-');
    for (const target of ['design', 'artifact'] as const) {
      for (const extension of assetExtensionsOf(target)) {
        const { asset } = await storeAsset(folder, { name: `${target}.${extension}`, bytes: Buffer.from(extension), source: extension });
        expect(servedContentType(asset), `${target} .${extension}`).toBeDefined();
      }
    }
    const libraries = [...assetExtensionsOf('artifact')].filter((extension) => !assetExtensionsOf('design').has(extension));
    expect(libraries.map((extension) => servedContentType(`assets/a.${extension}`)?.split(';')[0])).toEqual(libraries.map(() => expect.stringMatching(/^(text\/javascript|text\/css|application\/json)$/)));
  });
});

describe('ImportAsset of a library into an artifact', () => {
  const signal = new AbortController().signal;
  const none = (): boolean => false;
  const copied = async (read: Promise<{ name: string; bytes: Buffer }>): Promise<[string, string]> => {
    const { name, bytes } = await read;
    return [name, bytes.toString('hex')];
  };

  it('copies each library type byte for byte from a project path, a file and a URL into an artifact, and refuses it for a design', async () => {
    const { project, files } = setUp();
    const elsewhere = tempDir('design-assets-libraries-');
    stubFetch((url) => new Response(LIBRARIES[url.slice(url.lastIndexOf('/') + 1)]!, { status: 200 }));
    for (const [name, bytes] of Object.entries(LIBRARIES)) {
      fs.writeFileSync(path.join(project, name), bytes);
      fs.writeFileSync(path.join(elsewhere, name), bytes);
      const url = `https://cdn.example.com/npm/chart.js@4.4.1/dist/${name}`;
      expect(await copied(projectAsset(files(name), name, 'artifact')), name).toEqual([name, bytes.toString('hex')]);
      expect(await copied(fileAsset(path.join(elsewhere, name), elsewhere, 'artifact')), name).toEqual([name, bytes.toString('hex')]);
      expect(await copied(urlAsset(url, signal, none, 'artifact')), name).toEqual([name, bytes.toString('hex')]);
      await expect(projectAsset(files(name), name), name).rejects.toThrow(/is not a font or image ImportAsset copies/);
      await expect(fileAsset(path.join(elsewhere, name), elsewhere), name).rejects.toThrow(/holds no font or image ImportAsset copies/);
      await expect(urlAsset(url, signal, none), name).rejects.toThrow(/holds no font or image ImportAsset copies/);
    }
    fs.writeFileSync(path.join(elsewhere, 'logo.png'), PNG);
    expect(await copied(fileAsset(path.join(elsewhere, 'logo.png'), elsewhere, 'artifact'))).toEqual(['logo.png', PNG.toString('hex')]);
  });

  it('refuses text that is not UTF-8 or holds a NUL byte, a type no page loads, bytes another type names and text with no extension', async () => {
    const { project, files } = setUp();
    const cases: readonly (readonly [string, Buffer, RegExp])[] = [
      ['broken.js', Buffer.from([0x61, 0xc3, 0x28, 0x62]), /is named \.js but is not UTF-8 text without NUL bytes/],
      ['zeroed.css', Buffer.from('a{}\0b{}'), /is named \.css but is not UTF-8 text without NUL bytes/],
      ['image.json', PNG, /is named \.json but is not UTF-8 text without NUL bytes/],
      ['lib.wasm', WASM, /font, image or library ImportAsset copies/],
      ['chart.umd.min.js.map', Buffer.from('{"version":3,"sources":[],"mappings":""}'), /font, image or library ImportAsset copies/],
    ];
    for (const [name, bytes, reason] of cases) {
      fs.writeFileSync(path.join(project, name), bytes);
      for (const read of [() => projectAsset(files(name), name, 'artifact'), () => fileAsset(path.join(project, name), project, 'artifact')]) {
        const refused = read();
        await expect(refused, name).rejects.toBeInstanceOf(AssetRefusedError);
        await expect(refused, name).rejects.toThrow(reason);
      }
    }
    fs.writeFileSync(path.join(project, 'script.png'), 'window.answer = 42;');
    await expect(fileAsset(path.join(project, 'script.png'), project, 'artifact')).rejects.toThrow(/holds no font, image or library ImportAsset copies/);
    fs.writeFileSync(path.join(project, 'chart'), 'window.answer = 42;');
    await expect(fileAsset(path.join(project, 'chart'), project, 'artifact')).rejects.toThrow(/has no extension.*text is not sniffed/);
    fs.writeFileSync(path.join(project, 'module'), WASM);
    await expect(fileAsset(path.join(project, 'module'), project, 'artifact')).rejects.toThrow(/has no extension.*text is not sniffed/);
  });

  it('keeps the 5 MiB cap and the link refusal for a library', async () => {
    const { project, files } = setUp();
    fs.writeFileSync(path.join(project, 'big.js'), Buffer.alloc(MAX_ASSET_BYTES + 1, 0x61));
    await expect(projectAsset(files('big.js'), 'big.js', 'artifact')).rejects.toThrow(/larger than 5 MiB/);
    await expect(fileAsset(path.join(project, 'big.js'), project, 'artifact')).rejects.toThrow(/larger than 5 MiB/);
    stubFetch(() => new Response(Buffer.alloc(MAX_ASSET_BYTES + 1, 0x61), { status: 200 }));
    await expect(urlAsset('https://cdn.example.com/big.js', signal, none, 'artifact')).rejects.toThrow(/Response too large/);
    fs.writeFileSync(path.join(project, 'a.js'), 'window.a = 1;');
    fs.linkSync(path.join(project, 'a.js'), path.join(project, 'b.js'));
    await expect(projectAsset(files('b.js'), 'b.js', 'artifact')).rejects.toThrow(/more than one hard link/);
    await expect(fileAsset(path.join(project, 'b.js'), project, 'artifact')).rejects.toThrow(/more than one hard link/);
  });
});

describe('storeAsset', () => {
  const asset = (name: string, bytes: string) => ({ name, bytes: Buffer.from(bytes), source: name });

  it('numbers a name another file there takes in another case, so no version holds two names differing only in case', async () => {
    const folder = tempDir('design-assets-folder-');
    fs.mkdirSync(path.join(folder, 'assets'));
    fs.writeFileSync(path.join(folder, 'assets', 'logo.png'), 'one');
    expect((await storeAsset(folder, asset('Logo.png', 'two'))).asset).toBe('assets/Logo-2.png');
  });

  it('admits only the name it writes, reading only a taken name of the same size', async () => {
    const folder = tempDir('design-assets-folder-');
    fs.mkdirSync(path.join(folder, 'assets'));
    fs.writeFileSync(path.join(folder, 'assets', 'logo.png'), 'one');
    fs.writeFileSync(path.join(folder, 'assets', 'logo-2.png'), 'a longer one');
    const admitted: string[] = [];
    const stored = await storeAsset(folder, asset('logo.png', 'two'), async (relPath) => { admitted.push(relPath); });
    expect(stored).toEqual({ asset: 'assets/logo-3.png', bytes: 3, source: 'logo.png', written: true });
    expect([...new Set(admitted)]).toEqual(['assets/logo-3.png']);
    expect((await storeAsset(folder, asset('logo.png', 'a longer one'), async (relPath) => { admitted.push(relPath); })).asset).toBe('assets/logo-2.png');
  });

  it('numbers a device name Windows reserves, and cuts a long name so its temporary file still fits', async () => {
    const folder = tempDir('design-assets-folder-');
    expect((await storeAsset(folder, asset('con.png', 'x'))).asset).toBe('assets/con-2.png');
    const long = await storeAsset(folder, asset(`${'a'.repeat(300)}.png`, 'x'));
    expect(long.written).toBe(true);
    expect(path.basename(long.asset).length).toBeLessThanOrEqual(200);
    expect(long.asset.endsWith('.png')).toBe(true);
  });

  it('refuses an assets/ that is a link out of the folder, writing nothing where it leads', async () => {
    const folder = tempDir('design-assets-folder-');
    const outside = tempDir('design-assets-outside-');
    fs.symlinkSync(outside, path.join(folder, 'assets'), 'junction');
    await expect(storeAsset(folder, asset('logo.png', 'x'))).rejects.toBeInstanceOf(AssetRefusedError);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('reuses a file of the same name and bytes without admitting a write, since it writes nothing', async () => {
    const folder = tempDir('design-assets-folder-');
    fs.mkdirSync(path.join(folder, 'assets'));
    fs.writeFileSync(path.join(folder, 'assets', 'logo.png'), 'same');
    const admit = vi.fn(async () => { throw new AssetRefusedError('no write is admitted'); });
    expect(await storeAsset(folder, asset('logo.png', 'same'), admit)).toEqual({ asset: 'assets/logo.png', bytes: 4, source: 'logo.png', written: false });
    expect(admit).not.toHaveBeenCalled();
  });

  it('never replaces a file that took its name after assets/ was read, and numbers past it', async () => {
    const folder = tempDir('design-assets-folder-');
    const dir = path.join(folder, 'assets');
    fs.mkdirSync(dir);
    const stored = await storeAsset(folder, asset('logo.png', 'mine'), async (relPath) => {
      if (relPath === 'assets/logo.png') fs.writeFileSync(path.join(dir, 'logo.png'), 'theirs');
    });
    expect(stored).toMatchObject({ asset: 'assets/logo-2.png', written: true });
    expect(fs.readFileSync(path.join(dir, 'logo.png'), 'utf8')).toBe('theirs');
    expect(fs.readFileSync(path.join(dir, 'logo-2.png'), 'utf8')).toBe('mine');
    expect(fs.readdirSync(dir).sort()).toEqual(['logo-2.png', 'logo.png']);
  });

  // APFS folds `ſ` to `s` and the Kelvin sign to `k`, which an ASCII fold of the listing misses
  it.runIf(process.platform === 'darwin')('numbers a name the file system folds to one already there beyond ASCII', async () => {
    const folder = tempDir('design-assets-folder-');
    fs.mkdirSync(path.join(folder, 'assets'));
    fs.writeFileSync(path.join(folder, 'assets', '\u017Ftyle.png'), 'one');
    expect(await storeAsset(folder, asset('style.png', 'two'))).toMatchObject({ asset: 'assets/style-2.png', written: true });
    expect(fs.readFileSync(path.join(folder, 'assets', '\u017Ftyle.png'), 'utf8')).toBe('one');
  });

  it('writes only into a folder named assets exactly, which pages load and bundles carry', async () => {
    const folder = tempDir('design-assets-folder-');
    fs.mkdirSync(path.join(folder, 'Assets'));
    const caseless = fs.existsSync(path.join(folder, 'assets'));
    if (caseless) {
      await expect(storeAsset(folder, asset('logo.png', 'x'))).rejects.toThrow('Assets/ is spelled in another case than assets/');
      expect(fs.readdirSync(folder)).toEqual(['Assets']);
      expect(fs.readdirSync(path.join(folder, 'Assets'))).toEqual([]);
    } else {
      expect(await storeAsset(folder, asset('logo.png', 'x'))).toMatchObject({ asset: 'assets/logo.png', written: true });
      expect(fs.readdirSync(path.join(folder, 'assets'))).toEqual(['logo.png']);
    }
  });

  it('never reads or reuses a link at a candidate name', async () => {
    const folder = tempDir('design-assets-folder-');
    const outside = tempDir('design-assets-outside-');
    fs.writeFileSync(path.join(outside, 'secret.png'), 'x');
    fs.mkdirSync(path.join(folder, 'assets'));
    try {
      fs.symlinkSync(path.join(outside, 'secret.png'), path.join(folder, 'assets', 'logo.png'), 'file');
    } catch (err) {
      // a file symlink on Windows needs Developer Mode or an elevated shell
      if ((err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    expect(await storeAsset(folder, asset('logo.png', 'x'))).toMatchObject({ asset: 'assets/logo-2.png', written: true });
  });
});

describe('readAssetSource', () => {
  const temp: string[] = [];
  afterEach(() => {
    for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const fileOf = (bytes: Uint8Array): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-asset-source-'));
    temp.push(dir);
    const file = path.join(dir, 'image.png');
    fs.writeFileSync(file, bytes);
    return file;
  };

  it('reserves the file\'s own size and one byte, not the cap, however large the cap is', async () => {
    const bytes = new Uint8Array(300).fill(7);
    const file = fileOf(bytes);
    const reserved = vi.spyOn(Buffer, 'allocUnsafe');
    const read = await readAssetSource(file, 'image.png', 40 * 1024 * 1024);
    expect(reserved.mock.calls.map(([size]) => size)).toEqual([301]);
    expect(new Uint8Array(read)).toEqual(bytes);
  });

  it('refuses a file that grew after its size was read, and one past the cap from its size alone', async () => {
    const file = fileOf(new Uint8Array(300));
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await open(...args);
      const stat = handle.stat.bind(handle) as (options: { bigint: true }) => Promise<fs.BigIntStats>;
      // the size as it was before the file grew by 100 bytes
      vi.spyOn(handle, 'stat').mockImplementation((async (options: { bigint: true }) => Object.assign(await stat(options), { size: 200n })) as never);
      return handle;
    });
    await expect(readAssetSource(file, 'image.png', 1024)).rejects.toThrow('image.png changed while it was read');
    vi.restoreAllMocks();
    const reserved = vi.spyOn(Buffer, 'allocUnsafe');
    await expect(readAssetSource(file, 'image.png', 299)).rejects.toBeInstanceOf(AssetRefusedError);
    expect(reserved).not.toHaveBeenCalled();
  });
});

describe('sniffAsset on an ISO BMFF file', () => {
  const ftyp = (size: number, major: string, ...compatible: string[]): Uint8Array => {
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, size);
    bytes.set([...'ftyp', ...major, '\0', '\0', '\0', '\0', ...compatible.join('')].map((char) => char.charCodeAt(0)), 4);
    return bytes;
  };

  it('names an AVIF by its major or a compatible brand, read from the first 1445 bytes only', () => {
    expect(sniffAsset(ftyp(32, 'avif'))).toBe('avif');
    expect(sniffAsset(ftyp(32, 'mif1', 'miaf', 'avis'))).toBe('avif');
    expect(sniffAsset(ftyp(32, 'isom', 'mp41'))).toBeUndefined();
    const padded = ftyp(8 * 1024 * 1024, 'isom');
    padded.set([...'avif'].map((char) => char.charCodeAt(0)), 4096);
    expect(sniffAsset(padded)).toBeUndefined();
  });
});
