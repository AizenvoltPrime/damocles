import { onBeforeUnmount, shallowRef, watch, type Ref } from 'vue';
import { cacheResultImages, holdResultImages, releaseResultImages } from './result-image-cache';

// Artifact page thumbnails, as object URLs in the result image cache, and the requests for them. Module state, never a
// store: the cards that show a thumbnail hold its entry, and nothing else does, so an unshown one may be evicted.
const JPEG = 'data:image/jpeg;base64,';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

// artifact id → the cache key of its newest thumbnail the cache kept; replaced on each such arrival, so a card follows it
const keys = shallowRef<ReadonlyMap<string, string>>(new Map());
let arrivals = 0;
// asked for and not answered yet: one request in flight per artifact
const inFlight = new Set<string>();
// core said the artifact has none; core pushes one once its tab captured it
const noneYet = new Set<string>();

/** Keeps core's thumbnail for `artifactId`; an absent `dataUrl` means the artifact has none yet. */
export function storeArtifactThumbnail(artifactId: string, dataUrl: string | undefined): void {
  inFlight.delete(artifactId);
  if (dataUrl === undefined) {
    noneYet.add(artifactId);
    return;
  }
  const data = dataUrl.startsWith(JPEG) ? dataUrl.slice(JPEG.length) : '';
  if (!BASE64.test(data)) {
    console.error(`[artifacts] a thumbnail of ${artifactId} is no JPEG data URL`);
    return;
  }
  noneYet.delete(artifactId);
  arrivals += 1;
  const key = `artifactThumbnail\0${artifactId}\0${arrivals}`;
  cacheResultImages(key, [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }]);
  releaseResultImages(key);
  // with every other image held the cache drops the arrival at once; no shown card follows it, and one that mounts later asks
  if (holdResultImages(key) === undefined) return;
  releaseResultImages(key);
  keys.value = new Map(keys.value).set(artifactId, key);
}

/**
 * A mounted card's thumbnail of `artifactId` (undefined: none wanted), held in the cache while shown. One it lacks is asked
 * for with `request` at most once per mount, never while a request is in flight or core said there is none yet.
 */
export function useArtifactThumbnail(artifactId: () => string | undefined, request: (artifactId: string) => void): Readonly<Ref<string | undefined>> {
  const url = shallowRef<string | undefined>(undefined);
  let heldKey: string | undefined;
  let asked = false;
  function release(): void {
    if (heldKey !== undefined) releaseResultImages(heldKey);
    heldKey = undefined;
    url.value = undefined;
  }
  watch([artifactId, () => {
    const id = artifactId();
    return id === undefined ? undefined : keys.value.get(id);
  }], ([id, key]) => {
    release();
    if (id === undefined) return;
    const shown = key === undefined ? undefined : holdResultImages(key)?.[0];
    if (key !== undefined && shown !== undefined) {
      heldKey = key;
      url.value = shown;
      return;
    }
    if (asked || inFlight.has(id) || noneYet.has(id)) return;
    asked = true;
    inFlight.add(id);
    request(id);
  }, { immediate: true });
  onBeforeUnmount(release);
  return url;
}
