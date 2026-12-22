import { parseViewerBoot, type DamoclesViewerApi, type ViewerBoot, type ViewerReport } from '../../shared/file-viewer-api';

const FILE_URL = '/file';
const CONTROLS_LIST = 'nodownload noremoteplayback';
// MediaError codes: the stream could not be decoded, or no decoder takes its format.
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;
const SVG_NS = 'http://www.w3.org/2000/svg';
// lucide's "music" glyph, the shell's icon for an audio tab.
const MUSIC_PATHS = ['M9 18V5l12-2v13', 'M6 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6', 'M18 13a3 3 0 1 0 0 6 3 3 0 1 0 0-6'];

type Fact = Pick<ViewerReport, 'state' | 'media' | 'width' | 'height' | 'durationMs'>;

function readBoot(doc: Document): Extract<ViewerBoot, { format: 'media' }> {
  const text = doc.getElementById('viewer-boot')?.textContent;
  if (text === undefined || text === null) throw new Error('the page has no boot record');
  const boot = parseViewerBoot(JSON.parse(text));
  if (!boot || boot.format !== 'media') throw new Error('the boot record is not a media page\'s');
  return boot;
}

function viewerRoot(doc: Document): HTMLElement {
  const root = doc.getElementById('viewer');
  if (!root) throw new Error('the page has no #viewer');
  return root;
}

const lengthMs = (seconds: number): number => (Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0);

function playerArea(doc: Document, element: HTMLMediaElement): HTMLElement {
  // Time and seek read left to right whatever the page's direction.
  const area = doc.createElement('div');
  area.className = 'player';
  area.dir = 'ltr';
  area.append(element);
  return area;
}

function musicIcon(doc: Document): HTMLElement {
  const icon = doc.createElement('span');
  icon.className = 'audio-icon';
  icon.setAttribute('aria-hidden', 'true');
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [name, value] of [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']] as const) svg.setAttribute(name, value);
  for (const d of MUSIC_PATHS) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  icon.append(svg);
  return icon;
}

/** Plays the view's file: the stream decides between the video and the audio card; main hears every change of state. */
export function startMediaPage(doc: Document, viewer: DamoclesViewerApi): void {
  const boot = readBoot(doc);
  const root = viewerRoot(doc);

  let fact: Fact = { state: 'loading', media: 'unknown', width: 0, height: 0, durationMs: 0 };
  let element: HTMLMediaElement | undefined;
  let listening: AbortController | undefined;
  let lastSent = '';

  function report(): void {
    const playing = fact.state === 'ready' && element !== undefined && !element.paused;
    const state: ViewerReport = {
      ...fact,
      playing,
      pictureInPicture: element !== undefined && doc.pictureInPictureElement === element,
      fullscreen: doc.fullscreenElement !== null && doc.fullscreenElement !== undefined,
    };
    const sent = JSON.stringify(state);
    if (sent === lastSent) return;
    lastSent = sent;
    viewer.report(state);
  }

  function update(next: Partial<Fact>): void {
    fact = { ...fact, ...next };
    report();
  }

  function onError(failed: HTMLMediaElement): void {
    const code = failed.error?.code;
    update({ state: code === MEDIA_ERR_DECODE || code === MEDIA_ERR_SRC_NOT_SUPPORTED ? 'unsupported' : 'readError' });
  }

  // One element at a time: a replaced element's events stop counting, and it stops reading the file.
  function attach(next: HTMLMediaElement): AbortSignal {
    drop();
    element = next;
    listening = new AbortController();
    const { signal } = listening;
    next.addEventListener('error', () => onError(next), { signal });
    for (const type of ['play', 'pause', 'enterpictureinpicture', 'leavepictureinpicture']) next.addEventListener(type, report, { signal });
    next.addEventListener('durationchange', () => {
      if (fact.state === 'ready') update({ durationMs: lengthMs(next.duration) });
    }, { signal });
    next.preload = 'metadata';
    next.src = FILE_URL;
    return signal;
  }

  function drop(): void {
    listening?.abort();
    if (!element) return;
    element.removeAttribute('src');
    element.load();
    element.remove();
    element = undefined;
  }

  function showVideo(video: HTMLVideoElement, signal: AbortSignal): void {
    video.controls = true;
    video.setAttribute('controlslist', CONTROLS_LIST);
    video.setAttribute('aria-label', boot.labels.video);
    video.addEventListener('resize', () => update({ width: video.videoWidth, height: video.videoHeight }), { signal });
    update({ state: 'ready', media: 'video', width: video.videoWidth, height: video.videoHeight, durationMs: lengthMs(video.duration) });
    video.focus({ preventScroll: true });
  }

  function showAudio(): void {
    const audio = doc.createElement('audio');
    audio.className = 'audio';
    audio.controls = true;
    audio.setAttribute('controlslist', CONTROLS_LIST);
    audio.setAttribute('aria-label', boot.labels.audio);
    const signal = attach(audio);
    audio.addEventListener('loadedmetadata', () => {
      update({ state: 'ready', media: 'audio', width: 0, height: 0, durationMs: lengthMs(audio.duration) });
      audio.focus({ preventScroll: true });
    }, { signal });

    const name = doc.createElement('p');
    name.className = 'audio-name';
    name.dir = 'auto';
    name.textContent = boot.fileName;
    const head = doc.createElement('div');
    head.className = 'audio-head';
    head.append(musicIcon(doc), name);
    const card = doc.createElement('div');
    card.className = 'audio-card';
    card.append(head, playerArea(doc, audio));
    root.replaceChildren(card);
  }

  function load(): void {
    fact = { state: 'loading', media: 'unknown', width: 0, height: 0, durationMs: 0 };
    const video = doc.createElement('video');
    video.className = 'video';
    const signal = attach(video);
    video.addEventListener('loadedmetadata', () => {
      if (video.videoWidth === 0) showAudio();
      else showVideo(video, signal);
    }, { signal });
    root.replaceChildren(playerArea(doc, video));
    report();
  }

  doc.addEventListener('fullscreenchange', report);
  viewer.onCommand((command) => {
    switch (command.kind) {
      case 'pause': element?.pause(); break;
      case 'reload': load(); break;
      // a refusal means the page left fullscreen already, which is what main asked for
      case 'exit-fullscreen': if (doc.fullscreenElement) doc.exitFullscreen().catch(() => undefined); break;
    }
  });
  load();
}
