// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DamoclesViewerApi, ViewerCommand, ViewerReport } from '../../../shared/file-viewer-api';
import { startMediaPage } from '../media-page';

const BOOT = { format: 'media', fileName: 'demo-walkthrough.mp4', labels: { video: 'Video: demo-walkthrough.mp4', audio: 'Audio: demo-walkthrough.mp4' } };

interface FakeViewer extends DamoclesViewerApi {
  readonly reports: ViewerReport[];
  command(command: ViewerCommand): void;
}

function fakeViewer(): FakeViewer {
  const reports: ViewerReport[] = [];
  let listener: ((command: ViewerCommand) => void) | undefined;
  return {
    reports,
    report: (state) => { reports.push(state as ViewerReport); },
    openLink: () => { throw new Error('a media page opens no link'); },
    copyChunk: () => Promise.reject(new Error('a media page sends no copy')),
    copyEnd: () => Promise.reject(new Error('a media page sends no copy')),
    copyFailed: () => { throw new Error('a media page sends no copy'); },
    onCommand: (next) => { listener = next; },
    command: (command) => {
      if (!listener) throw new Error('the page took no commands');
      listener(command);
    },
  };
}

function writePage(boot: unknown = BOOT): void {
  const script = document.createElement('script');
  script.type = 'application/json';
  script.id = 'viewer-boot';
  script.textContent = JSON.stringify(boot);
  const main = document.createElement('main');
  main.id = 'viewer';
  document.body.replaceChildren(script, main);
}

const viewerRoot = (): HTMLElement => document.getElementById('viewer')!;
const video = (): HTMLVideoElement => viewerRoot().querySelector('video')!;
const audio = (): HTMLAudioElement => viewerRoot().querySelector('audio')!;

// happy-dom decodes nothing: each test states what the element learned from the stream.
function metadata(element: HTMLMediaElement, facts: { videoWidth?: number; videoHeight?: number; duration: number }): void {
  if (element instanceof HTMLVideoElement) {
    Object.defineProperty(element, 'videoWidth', { configurable: true, get: () => facts.videoWidth ?? 0 });
    Object.defineProperty(element, 'videoHeight', { configurable: true, get: () => facts.videoHeight ?? 0 });
  }
  Object.defineProperty(element, 'duration', { configurable: true, get: () => facts.duration });
  element.dispatchEvent(new Event('loadedmetadata'));
}

function fail(element: HTMLMediaElement, code: number): void {
  Object.defineProperty(element, 'error', { configurable: true, get: () => ({ code, message: '' }) });
  element.dispatchEvent(new Event('error'));
}

function setPaused(element: HTMLMediaElement, paused: boolean): void {
  Object.defineProperty(element, 'paused', { configurable: true, get: () => paused });
  element.dispatchEvent(new Event(paused ? 'pause' : 'play'));
}

const LOADING: ViewerReport = { state: 'loading', media: 'unknown', width: 0, height: 0, durationMs: 0, playing: false, pictureInPicture: false, fullscreen: false };

let viewer: FakeViewer;
beforeEach(() => {
  writePage();
  viewer = fakeViewer();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('loading', () => {
  it('starts the file in a video that loads only its metadata, in a left-to-right player area, and reports loading', () => {
    startMediaPage(document, viewer);
    expect(video().getAttribute('src')).toBe('/file');
    expect(video().preload).toBe('metadata');
    expect(video().closest('[dir]')?.getAttribute('dir')).toBe('ltr');
    expect(viewer.reports).toEqual([LOADING]);
  });

  it('refuses a page without a valid boot record', () => {
    writePage({ ...BOOT, format: 'pdf' });
    expect(() => startMediaPage(document, viewer)).toThrow();
    document.body.replaceChildren();
    expect(() => startMediaPage(document, viewer)).toThrow();
  });
});

describe('a video', () => {
  it('shows the native controls without download or remote playback, named by its label, and reports its size and length', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 1920, videoHeight: 1080, duration: 141.4996 });
    expect(video().controls).toBe(true);
    expect(video().getAttribute('controlslist')?.split(' ').sort()).toEqual(['nodownload', 'noremoteplayback']);
    expect(video().getAttribute('aria-label')).toBe('Video: demo-walkthrough.mp4');
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'ready', media: 'video', width: 1920, height: 1080, durationMs: 141500 });
    // The shell draws every word; the page adds none of its own.
    expect(viewerRoot().textContent).toBe('');
    expect(viewerRoot().querySelector('[style]')).toBeNull();
  });

  it('reports a length the stream does not know as zero, and the length once it learns it', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 1080, videoHeight: 1920, duration: Number.POSITIVE_INFINITY });
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'ready', width: 1080, height: 1920, durationMs: 0 });
    Object.defineProperty(video(), 'duration', { configurable: true, get: () => 38 });
    video().dispatchEvent(new Event('durationchange'));
    expect(viewer.reports.at(-1)).toMatchObject({ durationMs: 38000 });
  });

  it('reports play, pause, picture-in-picture and fullscreen, and nothing when nothing changed', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 640, videoHeight: 360, duration: 2 });
    const before = viewer.reports.length;
    setPaused(video(), false);
    expect(viewer.reports.at(-1)).toMatchObject({ playing: true });
    video().dispatchEvent(new Event('playing'));
    video().dispatchEvent(new Event('timeupdate'));
    expect(viewer.reports).toHaveLength(before + 1);

    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => video() });
    video().dispatchEvent(new Event('enterpictureinpicture'));
    expect(viewer.reports.at(-1)).toMatchObject({ playing: true, pictureInPicture: true });
    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => null });
    video().dispatchEvent(new Event('leavepictureinpicture'));
    expect(viewer.reports.at(-1)).toMatchObject({ pictureInPicture: false });

    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => video() });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(viewer.reports.at(-1)).toMatchObject({ fullscreen: true });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(viewer.reports.at(-1)).toMatchObject({ fullscreen: false });

    setPaused(video(), true);
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'ready', media: 'video', width: 640, height: 360, durationMs: 2000 });
  });
});

describe('audio', () => {
  it('opens a stream with no picture as the audio card: the file name and native audio controls, named by its label', () => {
    startMediaPage(document, viewer);
    const probe = video();
    metadata(probe, { videoWidth: 0, duration: 192 });
    expect(probe.isConnected).toBe(false);
    expect(probe.hasAttribute('src')).toBe(false);
    expect(viewer.reports.at(-1)).toEqual(LOADING);

    expect(audio().getAttribute('src')).toBe('/file');
    expect(audio().controls).toBe(true);
    expect(audio().getAttribute('controlslist')?.split(' ').sort()).toEqual(['nodownload', 'noremoteplayback']);
    expect(audio().getAttribute('aria-label')).toBe('Audio: demo-walkthrough.mp4');
    expect(audio().closest('[dir]')?.getAttribute('dir')).toBe('ltr');
    expect(viewerRoot().textContent).toBe('demo-walkthrough.mp4');

    metadata(audio(), { duration: 192.2 });
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state: 'ready', media: 'audio', durationMs: 192200 });
    setPaused(audio(), false);
    expect(viewer.reports.at(-1)).toMatchObject({ media: 'audio', playing: true });
  });

  it('maps the audio element\'s errors as the video\'s', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 0, duration: 3 });
    fail(audio(), 2);
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'readError', playing: false });
  });
});

describe('errors', () => {
  it.each([[3, 'unsupported'], [4, 'unsupported'], [2, 'readError'], [1, 'readError']] as const)('reports media error %i as %s', (code, state) => {
    startMediaPage(document, viewer);
    fail(video(), code);
    expect(viewer.reports.at(-1)).toEqual({ ...LOADING, state });
  });

  it('keeps the size it read when a stream that played fails later', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 640, videoHeight: 360, duration: 2 });
    fail(video(), 2);
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'readError', media: 'video', width: 640, height: 360 });
  });
});

describe('commands', () => {
  it('pauses the element on pause', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 640, videoHeight: 360, duration: 2 });
    const pause = vi.spyOn(video(), 'pause').mockImplementation(() => undefined);
    viewer.command({ kind: 'pause' });
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('loads the file again from its start on reload, as a new element, and reports loading', () => {
    startMediaPage(document, viewer);
    metadata(video(), { videoWidth: 0, duration: 2 });
    const before = audio();
    fail(before, 2);
    viewer.command({ kind: 'reload' });
    expect(before.isConnected).toBe(false);
    expect(before.hasAttribute('src')).toBe(false);
    expect(viewerRoot().querySelectorAll('audio, video')).toHaveLength(1);
    expect(video().getAttribute('src')).toBe('/file');
    expect(viewer.reports.at(-1)).toEqual(LOADING);
    metadata(video(), { videoWidth: 1280, videoHeight: 720, duration: 5 });
    expect(viewer.reports.at(-1)).toMatchObject({ state: 'ready', media: 'video', width: 1280 });
  });

  it('leaves fullscreen on exit-fullscreen, and asks nothing outside it', () => {
    startMediaPage(document, viewer);
    const exit = vi.fn(async () => undefined);
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
    viewer.command({ kind: 'exit-fullscreen' });
    expect(exit).not.toHaveBeenCalled();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => video() });
    viewer.command({ kind: 'exit-fullscreen' });
    expect(exit).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    Reflect.deleteProperty(document, 'exitFullscreen');
  });

  it('takes a refused exit-fullscreen as the page having left already, with no unhandled rejection', async () => {
    startMediaPage(document, viewer);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    // not a vi.fn, whose spy handles the promise it returns
    let exits = 0;
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: async () => {
      exits++;
      throw new TypeError('Document not active');
    } });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => video() });
    try {
      viewer.command({ kind: 'exit-fullscreen' });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', unhandled);
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
      Reflect.deleteProperty(document, 'exitFullscreen');
    }
    expect(exits).toBe(1);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('ignores the events of an element a reload replaced', () => {
    startMediaPage(document, viewer);
    const first = video();
    viewer.command({ kind: 'reload' });
    const count = viewer.reports.length;
    fail(first, 3);
    expect(viewer.reports).toHaveLength(count);
  });
});
