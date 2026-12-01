// QueryDosDeviceW through koffi, required lazily behind the win32 check (docs/invariants.md "koffi is required lazily").

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INSUFFICIENT_BUFFER = 122;
// A device target is a UNICODE_STRING of at most 32767 characters, so this many always hold one with its terminators.
const MAX_TARGET_CHARACTERS = 65536;
// The NTSTATUS QueryDosDeviceW reports as ERROR_FILE_NOT_FOUND
const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034;
const SYMBOLIC_LINK_QUERY = 0x1;
const OBJ_CASE_INSENSITIVE = 0x40;
// UNICODE_STRING.MaximumLength is a USHORT, so a buffer of this many bytes holds any link target
const MAX_TARGET_BYTES = 0xfffe;

interface KoffiFunction {
  (...args: unknown[]): unknown;
  // runs the call on koffi's worker pool and calls back on this thread
  async: (...args: unknown[]) => void;
}

interface KoffiModule {
  load: (library: string) => { func: (convention: string, name: string, result: string, parameters: unknown[]) => KoffiFunction };
  struct: (members: Record<string, unknown>) => unknown;
  pointer: (type: unknown) => unknown;
  out: (type: unknown) => unknown;
  inout: (type: unknown) => unknown;
  sizeof: (type: unknown) => number;
}

interface DosDeviceApi {
  // Win32 QueryDosDeviceW: the characters written, 0 on failure
  queryDosDevice: (name: string, buffer: Buffer, length: number) => number;
  // koffi keeps the thread's last error from Node and V8 between its calls
  getLastError: () => number;
}

let api: DosDeviceApi | undefined;

// A load failure throws to the caller and is retried by the next call, never read as an answer.
function dosDeviceApi(): DosDeviceApi {
  if (api !== undefined) return api;
  if (process.platform !== 'win32') throw new Error('QueryDosDeviceW exists only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const kernel32 = (require('koffi') as KoffiModule).load('kernel32.dll');
  api = {
    queryDosDevice: kernel32.func('__stdcall', 'QueryDosDeviceW', 'uint32', ['str16', 'void*', 'uint32']) as DosDeviceApi['queryDosDevice'],
    getLastError: kernel32.func('__stdcall', 'GetLastError', 'uint32', []) as DosDeviceApi['getLastError'],
  };
  return api;
}

/**
 * The object-manager target Windows maps the DOS device `name` (a drive, `Z:`) to in this process's logon session, the first of
 * its targets; undefined when no device has that name. Asked at every call, never cached. Throws with the Win32 error code when
 * koffi does not load or the call fails.
 */
export function queryDosDevice(name: string): string | undefined {
  const { queryDosDevice: query, getLastError } = dosDeviceApi();
  for (let length = 1024; ; length *= 2) {
    const buffer = Buffer.alloc(length * 2);
    const written = query(name, buffer, length);
    if (written > 0) return buffer.toString('utf16le', 0, written * 2).split('\0', 1)[0];
    const code = getLastError();
    if (code === ERROR_FILE_NOT_FOUND) return undefined;
    if (code !== ERROR_INSUFFICIENT_BUFFER || length >= MAX_TARGET_CHARACTERS) throw new Error(`QueryDosDeviceW(${name}) failed with Win32 error ${code}`);
  }
}

interface UnicodeString {
  Length: number;
  MaximumLength: number;
  Buffer: Buffer;
}

interface LinkApi {
  // NtOpenSymbolicLinkObject, NtQuerySymbolicLinkObject and NtClose: each answers its NTSTATUS, so no thread's last error is read
  readonly open: KoffiFunction;
  readonly query: KoffiFunction;
  readonly close: KoffiFunction;
  readonly attributesLength: number;
}

let linkApi: LinkApi | undefined;

// A load failure throws to the caller and is retried by the next call, never read as an answer.
function symbolicLinkApi(): LinkApi {
  if (linkApi !== undefined) return linkApi;
  if (process.platform !== 'win32') throw new Error('NtQuerySymbolicLinkObject exists only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi = require('koffi') as KoffiModule;
  const ntdll = koffi.load('ntdll.dll');
  // anonymous, since koffi keeps a named type for the process and a module loaded again would declare it twice
  const unicodeString = koffi.struct({ Length: 'uint16', MaximumLength: 'uint16', Buffer: 'void*' });
  const objectAttributes = koffi.struct({ Length: 'uint32', RootDirectory: 'void*', ObjectName: koffi.pointer(unicodeString), Attributes: 'uint32', SecurityDescriptor: 'void*', SecurityQualityOfService: 'void*' });
  linkApi = {
    open: ntdll.func('__stdcall', 'NtOpenSymbolicLinkObject', 'uint32', [koffi.out(koffi.pointer('void*')), 'uint32', koffi.pointer(objectAttributes)]),
    query: ntdll.func('__stdcall', 'NtQuerySymbolicLinkObject', 'uint32', ['void*', koffi.inout(koffi.pointer(unicodeString)), 'void*']),
    close: ntdll.func('__stdcall', 'NtClose', 'uint32', ['void*']),
    attributesLength: koffi.sizeof(objectAttributes),
  };
  return linkApi;
}

function onWorker(call: KoffiFunction, ...args: unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    call.async(...args, (err: unknown, status: number) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(status)));
  });
}

const statusText = (status: number): string => `0x${status.toString(16).padStart(8, '0')}`;

/**
 * `queryDosDevice` off this thread, on koffi's worker pool: the target of the symbolic link `\??\<name>`, which is where
 * QueryDosDeviceW looks, in the logon session's devices and then the global ones. Rejects with the NTSTATUS when koffi does not load
 * or a call fails; asked at every call, never cached.
 */
export async function queryDosDeviceLater(name: string): Promise<string | undefined> {
  const { open, query, close, attributesLength } = symbolicLinkApi();
  const nameBuffer = Buffer.from(`\\??\\${name}`, 'utf16le');
  const objectName: UnicodeString = { Length: nameBuffer.length, MaximumLength: nameBuffer.length, Buffer: nameBuffer };
  const attributes = { Length: attributesLength, RootDirectory: null, ObjectName: objectName, Attributes: OBJ_CASE_INSENSITIVE, SecurityDescriptor: null, SecurityQualityOfService: null };
  const handle: unknown[] = [null];
  const opened = await onWorker(open, handle, SYMBOLIC_LINK_QUERY, attributes);
  if (opened === STATUS_OBJECT_NAME_NOT_FOUND) return undefined;
  if (opened !== 0) throw new Error(`NtOpenSymbolicLinkObject(\\??\\${name}) failed with NTSTATUS ${statusText(opened)}`);
  try {
    const targetBuffer = Buffer.alloc(MAX_TARGET_BYTES);
    const target: UnicodeString = { Length: 0, MaximumLength: targetBuffer.length, Buffer: targetBuffer };
    const queried = await onWorker(query, handle[0], target, null);
    if (queried !== 0) throw new Error(`NtQuerySymbolicLinkObject(\\??\\${name}) failed with NTSTATUS ${statusText(queried)}`);
    return targetBuffer.toString('utf16le', 0, target.Length).split('\0', 1)[0];
  } finally {
    await onWorker(close, handle[0]);
  }
}
