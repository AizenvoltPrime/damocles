// NetShareGetInfo through koffi, required lazily behind the win32 check (docs/invariants.md "koffi is required lazily").

const NERR_SUCCESS = 0;
const NERR_NET_NAME_NOT_FOUND = 2310;
// SHARE_INFO_2.shi2_type's low byte; a disk share is the only kind that holds files
const STYPE_MASK = 0xff;
const STYPE_DISKTREE = 0;

interface KoffiFunction {
  (...args: unknown[]): unknown;
  // runs the call on koffi's worker pool and calls back on this thread
  async: (...args: unknown[]) => void;
}

interface KoffiModule {
  load: (library: string) => { func: (convention: string, name: string, result: string, parameters: unknown[]) => KoffiFunction };
  struct: (name: string, members: Record<string, string>) => unknown;
  out: (type: unknown) => unknown;
  pointer: (type: string) => unknown;
  decode: (pointer: unknown, type: unknown) => unknown;
}

interface ShareInfo2 {
  readonly type: number;
  readonly path: string | null;
}

interface NetShareApi {
  // Win32 NetShareGetInfo: a NET_API_STATUS, the SHARE_INFO_2 buffer in `buffer[0]` on success
  getInfo: ((server: null, share: string, level: number, buffer: unknown[]) => number) & Pick<KoffiFunction, 'async'>;
  free: ((buffer: unknown) => number) & Pick<KoffiFunction, 'async'>;
  decode: (buffer: unknown) => ShareInfo2;
}

let api: NetShareApi | undefined;

// A load failure throws to the caller and is retried by the next call, never read as an answer.
function netShareApi(): NetShareApi {
  if (api !== undefined) return api;
  if (process.platform !== 'win32') throw new Error('NetShareGetInfo exists only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi = require('koffi') as KoffiModule;
  const netapi32 = koffi.load('netapi32.dll');
  const info = koffi.struct('SHARE_INFO_2', {
    netname: 'str16',
    type: 'uint32',
    remark: 'str16',
    permissions: 'uint32',
    maxUses: 'uint32',
    currentUses: 'uint32',
    path: 'str16',
    passwd: 'str16',
  });
  api = {
    getInfo: netapi32.func('__stdcall', 'NetShareGetInfo', 'uint32', ['str16', 'str16', 'uint32', koffi.out(koffi.pointer('void*'))]) as NetShareApi['getInfo'],
    free: netapi32.func('__stdcall', 'NetApiBufferFree', 'uint32', ['void*']) as NetShareApi['free'],
    decode: (buffer) => koffi.decode(buffer, info) as ShareInfo2,
  };
  return api;
}

/** Where a share of this computer keeps its files: its folder, no such disk share, or why Windows could not tell. */
export type ShareFolder = { readonly folder: string } | { readonly missing: true } | { readonly failed: string };

/** The folder this computer's share `name` holds, asked of the local server at every call; never contacts another computer. */
export function localShareFolder(name: string): ShareFolder {
  let lookup: NetShareApi;
  try {
    lookup = netShareApi();
  } catch (err) {
    return { failed: `koffi could not load NetShareGetInfo: ${(err as Error).message}` };
  }
  const buffer: unknown[] = [null];
  const status = lookup.getInfo(null, name, 2, buffer);
  if (status !== NERR_SUCCESS) return failedShare(name, status);
  try {
    return shareFolderOf(lookup.decode(buffer[0]));
  } finally {
    lookup.free(buffer[0]);
  }
}

/** `localShareFolder` asked off this thread, on koffi's worker pool; the buffer Windows answers in is decoded here and freed there. */
export async function localShareFolderLater(name: string): Promise<ShareFolder> {
  let lookup: NetShareApi;
  try {
    lookup = netShareApi();
  } catch (err) {
    return { failed: `koffi could not load NetShareGetInfo: ${(err as Error).message}` };
  }
  const buffer: unknown[] = [null];
  const status = await onWorker(lookup.getInfo, null, name, 2, buffer);
  if (status !== NERR_SUCCESS) return failedShare(name, status);
  try {
    return shareFolderOf(lookup.decode(buffer[0]));
  } finally {
    await onWorker(lookup.free, buffer[0]);
  }
}

function failedShare(name: string, status: number): ShareFolder {
  return status === NERR_NET_NAME_NOT_FOUND ? { missing: true } : { failed: `NetShareGetInfo(${name}) failed with error ${status}` };
}

function shareFolderOf(info: ShareInfo2): ShareFolder {
  return (info.type & STYPE_MASK) === STYPE_DISKTREE && info.path ? { folder: info.path } : { missing: true };
}

function onWorker(call: Pick<KoffiFunction, 'async'>, ...args: unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    call.async(...args, (err: unknown, status: number) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(status)));
  });
}
