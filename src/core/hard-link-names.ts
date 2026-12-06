// FindFirstFileNameW and FindNextFileNameW, and the mount points of a volume, through koffi, required lazily behind the win32 check
// (docs/invariants.md "koffi is required lazily").
import { lstatSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import * as path from 'node:path';

const INVALID_HANDLE_VALUE = -1;
// the longest path Windows opens, in UTF-16 units with the terminator, so no name or volume path needs a larger buffer
const MAX_PATH_CHARS = 32_768;

type KoffiFunction<F> = F & {
  // runs the call on koffi's worker pool and calls back on this thread
  async: (...args: unknown[]) => void;
};

interface KoffiModule {
  load: (library: string) => { func: (prototype: string) => unknown };
}

interface HardLinkApi {
  // Win32 GetVolumePathNameW: nonzero on success
  getVolumePathName: KoffiFunction<(file: string, buffer: Buffer, size: number) => number>;
  // Win32 GetVolumeNameForVolumeMountPointW: the `\\?\Volume{...}\` name of the volume mounted at a mount point; nonzero on success
  getVolumeNameForVolumeMountPoint: KoffiFunction<(mountPoint: string, buffer: Buffer, size: number) => number>;
  // Win32 GetVolumePathNamesForVolumeNameW: every mount point of a volume, NUL-separated and NUL-ended; nonzero on success
  getVolumePathNamesForVolumeName: KoffiFunction<(volume: string, buffer: Buffer, size: number, returned: number[]) => number>;
  // Win32 FindFirstFileNameW: a find handle, INVALID_HANDLE_VALUE on failure; size holds the characters written with the terminator
  findFirstFileName: KoffiFunction<(file: string, flags: number, size: number[], buffer: Buffer) => number>;
  // Win32 FindNextFileNameW: nonzero while a name was written
  findNextFileName: KoffiFunction<(handle: number, size: number[], buffer: Buffer) => number>;
  findClose: KoffiFunction<(handle: number) => number>;
  getLastError: () => number;
}

let api: HardLinkApi | undefined;

// A load failure throws to the caller and is retried by the next call, never read as an answer.
function hardLinkApi(): HardLinkApi {
  if (api !== undefined) return api;
  if (process.platform !== 'win32') throw new Error('FindFirstFileNameW exists only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const kernel32 = (require('koffi') as KoffiModule).load('kernel32.dll');
  api = {
    getVolumePathName: kernel32.func('int __stdcall GetVolumePathNameW(const char16_t *file, void *buffer, uint32_t size)') as HardLinkApi['getVolumePathName'],
    getVolumeNameForVolumeMountPoint: kernel32.func('int __stdcall GetVolumeNameForVolumeMountPointW(const char16_t *mountPoint, void *buffer, uint32_t size)') as HardLinkApi['getVolumeNameForVolumeMountPoint'],
    getVolumePathNamesForVolumeName: kernel32.func('int __stdcall GetVolumePathNamesForVolumeNameW(const char16_t *volume, void *buffer, uint32_t size, _Out_ uint32_t *returned)') as HardLinkApi['getVolumePathNamesForVolumeName'],
    findFirstFileName: kernel32.func('intptr __stdcall FindFirstFileNameW(const char16_t *file, uint32_t flags, _Inout_ uint32_t *size, void *buffer)') as HardLinkApi['findFirstFileName'],
    findNextFileName: kernel32.func('int __stdcall FindNextFileNameW(intptr handle, _Inout_ uint32_t *size, void *buffer)') as HardLinkApi['findNextFileName'],
    findClose: kernel32.func('int __stdcall FindClose(intptr handle)') as HardLinkApi['findClose'],
    getLastError: kernel32.func('uint32_t __stdcall GetLastError()') as HardLinkApi['getLastError'],
  };
  return api;
}

function onWorker<A extends unknown[]>(call: KoffiFunction<(...args: A) => number>, ...args: A): Promise<number> {
  return new Promise((resolve, reject) => {
    call.async(...args, (err: unknown, result: number) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(result)));
  });
}

const textOf = (buffer: Buffer, size: number): string => buffer.toString('utf16le', 0, Math.max(0, size - 1) * 2);
// asked in the `\\?\` form, which passes MAX_PATH, so the volume comes back in it
const volumeText = (buffer: Buffer): string => {
  const volume = buffer.toString('utf16le').split('\0', 1)[0]!;
  if (volume.startsWith('\\\\?\\UNC\\')) return `\\\\${volume.slice(8)}`;
  // a volume GUID path is a path only in its `\\?\` form
  if (/^\\\\\?\\Volume\{/i.test(volume)) return volume;
  return volume.startsWith('\\\\?\\') ? volume.slice(4) : volume;
};

/** `name` (volume-relative, `\Users\...`) as a full path on the volume whose mount point is `volume` (`C:\`, `C:\mnt\data\`). */
const onVolume = (volume: string, name: string): string => `${volume.replace(/\\+$/, '')}${name}`;

/** Every mount point of a volume, by a mount point it was asked through in lower case; take one per decision, as drive mappings are. */
export type VolumeMounts = Map<string, readonly string[]>;

const firstText = (buffer: Buffer): string => buffer.toString('utf16le').split('\0', 1)[0]!;
// `returned` characters of names, each ended by a NUL
const listText = (buffer: Buffer, returned: number): string[] => buffer.toString('utf16le', 0, returned * 2).split('\0').filter((mount) => mount !== '');
// the mount manager mounts no share elsewhere; the mount point asked through is the volume's whatever the list holds
const withAsked = (volume: string, listed: readonly string[] = []): readonly string[] => [...new Set([volume, ...listed])];
const isShare = (volume: string): boolean => volume.startsWith('\\\\') && !volume.startsWith('\\\\?\\');

/** Each of `relative` (FindFirstFileNameW's names) under every mount point of its volume, once as many as the file's `nlink`. */
function namesOnEveryMount(file: string, relative: readonly string[], nlink: bigint, mounts: readonly string[]): string[] {
  // a thread's last error may be another call's, so only the link count tells the list was read to its end
  if (BigInt(relative.length) < nlink) throw new Error(`FindNextFileNameW(${file}) gave ${relative.length} of its ${nlink} names`);
  return relative.flatMap((name) => mounts.map((mount) => onVolume(mount, name)));
}

/** A step of `namesOf`: a kernel32 call, which failed where `failed` says, or a read of a file's link count. */
type Step =
  | { readonly call: KoffiFunction<(...args: never[]) => number>; readonly args: readonly unknown[]; readonly failed?: { readonly when: (result: number) => boolean; readonly what: string } }
  | { readonly linkCount: string };

const call = (fn: KoffiFunction<(...args: never[]) => number>, args: readonly unknown[], failed?: (result: number) => boolean, what = ''): Step =>
  ({ call: fn, args, ...(failed === undefined ? {} : { failed: { when: failed, what } }) });

/** The names of `file` as steps, which `onThisThread` and `onWorkers` run, so both read them alike. */
function* namesOf(file: string, volumes: VolumeMounts, api: HardLinkApi): Generator<Step, string[], unknown> {
  const buffer = Buffer.alloc(MAX_PATH_CHARS * 2);
  const asked = path.toNamespacedPath(file);
  yield call(api.getVolumePathName, [asked, buffer, MAX_PATH_CHARS], (result) => result === 0, `GetVolumePathNameW(${file})`);
  const mounts = yield* mountPointsOf(volumeText(buffer), volumes, buffer, api);
  const size = [MAX_PATH_CHARS];
  const handle = (yield call(api.findFirstFileName, [asked, 0, size, buffer], (result) => result === INVALID_HANDLE_VALUE, `FindFirstFileNameW(${file})`)) as number;
  try {
    const names = [textOf(buffer, size[0]!)];
    const nlink = (yield { linkCount: file }) as bigint;
    for (size[0] = MAX_PATH_CHARS; (yield call(api.findNextFileName, [handle, size, buffer])) !== 0; size[0] = MAX_PATH_CHARS) names.push(textOf(buffer, size[0]!));
    return namesOnEveryMount(file, names, nlink, mounts);
  } finally {
    yield call(api.findClose, [handle]);
  }
}

function* mountPointsOf(volume: string, volumes: VolumeMounts, buffer: Buffer, api: HardLinkApi): Generator<Step, readonly string[], unknown> {
  const key = volume.toLowerCase();
  const known = volumes.get(key);
  if (known !== undefined) return known;
  let mounts = withAsked(volume);
  if (!isShare(volume)) {
    yield call(api.getVolumeNameForVolumeMountPoint, [volume, buffer, MAX_PATH_CHARS], (result) => result === 0, `GetVolumeNameForVolumeMountPointW(${volume})`);
    const returned = [0];
    yield call(api.getVolumePathNamesForVolumeName, [firstText(buffer), buffer, MAX_PATH_CHARS, returned], (result) => result === 0, `GetVolumePathNamesForVolumeNameW(${volume})`);
    mounts = withAsked(volume, listText(buffer, returned[0]!));
  }
  volumes.set(key, mounts);
  return mounts;
}

/** Runs `steps` to their end, each answered by `answer`, a step's failure thrown back into them so their `finally` steps run too. */
function runSteps<T>(steps: Generator<Step, T, unknown>, answer: (step: Step) => unknown): T {
  let next = steps.next();
  while (next.done !== true) {
    let answered: { readonly value: unknown } | { readonly error: unknown };
    try {
      answered = { value: answer(next.value) };
    } catch (error) {
      answered = { error };
    }
    next = 'error' in answered ? steps.throw(answered.error) : steps.next(answered.value);
  }
  return next.value;
}

async function runStepsLater<T>(steps: Generator<Step, T, unknown>, answer: (step: Step) => Promise<unknown>): Promise<T> {
  let next = steps.next();
  while (next.done !== true) {
    let answered: { readonly value: unknown } | { readonly error: unknown };
    try {
      answered = { value: await answer(next.value) };
    } catch (error) {
      answered = { error };
    }
    next = 'error' in answered ? steps.throw(answered.error) : steps.next(answered.value);
  }
  return next.value;
}

/**
 * Every name of the file at `file` (absolute, a local drive path as it resolves, so its volume is its own and no mapped or subst
 * letter's), each a full path under every mount point of its volume, itself included; the mount points are kept in `volumes`,
 * the names asked at every call. Throws with the Win32 error code when koffi does not load or a call fails, and where fewer names
 * than the file's link count are listed.
 */
export function hardLinkNames(file: string, volumes: VolumeMounts = new Map()): string[] {
  const api = hardLinkApi();
  return runSteps(namesOf(file, volumes, api), (step) => {
    // eslint-disable-next-line damocles/no-sync -- this thread's own read of the file it asks about, as every read of `names` is
    if ('linkCount' in step) return lstatSync(step.linkCount, { bigint: true }).nlink;
    const result = (step.call as unknown as (...args: readonly unknown[]) => number)(...step.args);
    // koffi keeps a call's last error only until this thread's next call
    if (step.failed?.when(result) === true) throw new Error(`${step.failed.what} failed with Win32 error ${api.getLastError()}`);
    return result;
  });
}

/** `hardLinkNames` off this thread, on koffi's worker pool, where a thread's last error is not read reliably at all. */
export async function hardLinkNamesLater(file: string, volumes: VolumeMounts = new Map()): Promise<string[]> {
  const api = hardLinkApi();
  return runStepsLater(namesOf(file, volumes, api), async (step) => {
    if ('linkCount' in step) return (await lstat(step.linkCount, { bigint: true })).nlink;
    const result = await onWorker(step.call, ...(step.args as never[]));
    if (step.failed?.when(result) === true) throw new Error(`${step.failed.what} failed`);
    return result;
  });
}
