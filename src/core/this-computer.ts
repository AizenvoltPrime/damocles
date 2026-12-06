// This computer's own names and hosts file as Windows answers them, with no network call. koffi is required lazily behind the
// win32 check (docs/invariants.md "koffi is required lazily").
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { hostsFolder, type DataBasePath, type HostsFolder } from './hosts-folder';

const ERROR_FILE_NOT_FOUND = 2;
const ERROR_MORE_DATA = 234;
const ERROR_UNSUPPORTED_TYPE = 1630;
// HKEY_LOCAL_MACHINE, and the key whose DataBasePath names the hosts file's folder
const HKEY_LOCAL_MACHINE = 0x80000002;
const TCPIP_PARAMETERS = 'SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters';
// RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND: either string type, read raw and expanded by ExpandEnvironmentStringsW
const STRING_RAW = 0x2 | 0x4 | 0x10000000;
const REG_EXPAND_SZ = 2;
// the longest path Windows opens, in UTF-16 units with the terminator; a longer value names no folder
const MAX_PATH_CHARS = 32_767;
// DNS_MAX_NAME_BUFFER_LENGTH: a buffer this long holds any computer name, so a call off the host thread needs no GetLastError
const NAME_CHARS = 256;
// COMPUTER_NAME_FORMAT: NetBIOS, DNS host name, DNS fully qualified and their physical forms. The DNS domain forms (2, 6) name
// a domain, not this computer.
const NAME_FORMATS = [0, 1, 3, 4, 5, 7] as const;

type KoffiFunction<F> = F & {
  // runs the call on koffi's worker pool and calls back on this thread
  async: (...args: unknown[]) => void;
};

interface KoffiModule {
  load: (library: string) => { func: (prototype: string) => unknown };
}

interface ThisComputerApi {
  // Win32 GetComputerNameExW: nonzero on success; size holds the characters written, or those needed with the terminator
  getComputerNameEx: KoffiFunction<(format: number, buffer: Buffer | null, size: number[]) => number>;
  getLastError: () => number;
  // Win32 RegGetValueW: a Win32 error code; size holds the bytes written, the terminator included
  regGetValue: KoffiFunction<(key: number, subKey: string, value: string, flags: number, type: number[], data: Buffer, size: number[]) => number>;
  // Win32 ExpandEnvironmentStringsW: the characters the expansion needs with its terminator, 0 on failure
  expandEnvironmentStrings: (source: string, buffer: Buffer, size: number) => number;
}

let api: ThisComputerApi | undefined;

// A load failure throws to the caller and is retried by the next call, never read as an answer.
function thisComputerApi(): ThisComputerApi {
  if (api !== undefined) return api;
  if (process.platform !== 'win32') throw new Error('GetComputerNameExW and RegGetValueW exist only on Windows');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const koffi = require('koffi') as KoffiModule;
  const kernel32 = koffi.load('kernel32.dll');
  const advapi32 = koffi.load('advapi32.dll');
  api = {
    getComputerNameEx: kernel32.func('int __stdcall GetComputerNameExW(int format, void *buffer, _Inout_ uint32_t *size)') as ThisComputerApi['getComputerNameEx'],
    getLastError: kernel32.func('uint32_t __stdcall GetLastError()') as ThisComputerApi['getLastError'],
    regGetValue: advapi32.func('long __stdcall RegGetValueW(intptr key, const char16_t *subKey, const char16_t *value, uint32_t flags, _Out_ uint32_t *type, void *data, _Inout_ uint32_t *size)') as ThisComputerApi['regGetValue'],
    expandEnvironmentStrings: kernel32.func('uint32_t __stdcall ExpandEnvironmentStringsW(const char16_t *source, void *buffer, uint32_t size)') as ThisComputerApi['expandEnvironmentStrings'],
  };
  return api;
}

function onWorker<A extends unknown[]>(call: KoffiFunction<(...args: A) => number>, ...args: A): Promise<number> {
  return new Promise((resolve, reject) => {
    call.async(...args, (err: unknown, result: number) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve(result)));
  });
}

/** RegGetValueW's out parameters for DataBasePath: its type, and a buffer of the longest path with the bytes written. */
interface RegistryOut {
  readonly type: number[];
  readonly data: Buffer;
  readonly size: number[];
}

function registryOut(): RegistryOut {
  const data = Buffer.alloc(MAX_PATH_CHARS * 2);
  return { type: [0], data, size: [data.length] };
}

// Tcpip\Parameters\DataBasePath read raw (RRF_NOEXPAND)
const dataBasePathArgs = ({ type, data, size }: RegistryOut) => [HKEY_LOCAL_MACHINE, TCPIP_PARAMETERS, 'DataBasePath', STRING_RAW, type, data, size] as const;

// DataBasePath from RegGetValueW's answer, a REG_EXPAND_SZ expanded against this process's environment, which reads no file.
function dataBasePathOf(status: number, { type, data, size }: RegistryOut): DataBasePath {
  if (status === ERROR_FILE_NOT_FOUND) return { kind: 'absent' };
  if (status === ERROR_UNSUPPORTED_TYPE || status === ERROR_MORE_DATA) return { kind: 'unusable' };
  if (status !== 0) throw new Error(`RegGetValueW HKLM\\${TCPIP_PARAMETERS} DataBasePath failed with Win32 error ${status}`);
  const text = data.toString('utf16le', 0, size[0]).replace(/\0+$/, '');
  if (type[0] !== REG_EXPAND_SZ) return { kind: 'text', folder: text };
  const { expandEnvironmentStrings, getLastError } = thisComputerApi();
  const expanded = Buffer.alloc(MAX_PATH_CHARS * 2);
  const needed = expandEnvironmentStrings(text, expanded, MAX_PATH_CHARS);
  if (needed === 0) throw new Error(`ExpandEnvironmentStringsW of DataBasePath failed with Win32 error ${getLastError()}`);
  if (needed > MAX_PATH_CHARS) return { kind: 'unusable' };
  return { kind: 'text', folder: expanded.toString('utf16le', 0, (needed - 1) * 2) };
}

function dataBasePath(): DataBasePath {
  const out = registryOut();
  return dataBasePathOf(thisComputerApi().regGetValue(...dataBasePathArgs(out)), out);
}

async function dataBasePathLater(): Promise<DataBasePath> {
  const out = registryOut();
  return dataBasePathOf(await onWorker(thisComputerApi().regGetValue, ...dataBasePathArgs(out)), out);
}

function computerName(format: number): string {
  const { getComputerNameEx, getLastError } = thisComputerApi();
  const size = [0];
  if (getComputerNameEx(format, null, size) !== 0) return '';
  const code = getLastError();
  if (code !== ERROR_MORE_DATA) throw new Error(`GetComputerNameExW(${format}) failed with Win32 error ${code}`);
  const buffer = Buffer.alloc(size[0]! * 2);
  if (getComputerNameEx(format, buffer, size) === 0) throw new Error(`GetComputerNameExW(${format}) failed with Win32 error ${getLastError()}`);
  return buffer.toString('utf16le', 0, size[0]! * 2);
}

// Off the host thread koffi's last error may be another call's, so the buffer holds any name and a failure names no code.
async function computerNameLater(format: number): Promise<string> {
  const buffer = Buffer.alloc(NAME_CHARS * 2);
  const size = [NAME_CHARS];
  if ((await onWorker(thisComputerApi().getComputerNameEx, format, buffer, size)) === 0) throw new Error(`GetComputerNameExW(${format}) failed`);
  return buffer.toString('utf16le', 0, size[0]! * 2);
}

/** Every name this computer has (GetComputerNameExW), asked at every call; a format with no name gives none. Throws when Windows cannot be asked. */
export function computerNames(): string[] {
  return NAME_FORMATS.map(computerName).filter((name) => name !== '');
}

/** `computerNames` asked off this thread, on koffi's worker pool. */
export async function computerNamesLater(): Promise<string[]> {
  return (await Promise.all(NAME_FORMATS.map(computerNameLater))).filter((name) => name !== '');
}

/** The hosts file's path in `found`, or none when it lies on a drive letter this logon session maps or substitutes (`hostsFolder`). */
function hostsFileIn(found: HostsFolder | undefined, mapped: string | null): string | undefined {
  return found === undefined || mapped !== null ? undefined : path.win32.join(found.folder, 'hosts');
}

function absentAsUndefined(err: unknown): undefined {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  throw err;
}

/**
 * The text of this computer's hosts file, from the folder Tcpip\Parameters\DataBasePath names (hosts-folder.ts), read at every
 * call; undefined when there is none, as Windows then reads no names from it, and when the value names no local folder or one
 * on a drive letter `mapped` (`mappedDrivePath`) sends elsewhere. Throws when Windows cannot be asked.
 */
export function hostsFileText(mapped: (root: string) => string | null): string | undefined {
  const found = hostsFolder(dataBasePath());
  const file = hostsFileIn(found, found?.drive === undefined ? null : mapped(found.drive));
  try {
    // eslint-disable-next-line damocles/no-sync -- a caller with no settle places a path synchronously; a local file of a few KB, about 40 µs
    return file === undefined ? undefined : readFileSync(file, 'utf8');
  } catch (err) {
    return absentAsUndefined(err);
  }
}

/** `hostsFileText` read off this thread: the registry on koffi's worker pool, the file through fs/promises. */
export async function hostsFileTextLater(mapped: (root: string) => Promise<string | null>): Promise<string | undefined> {
  const found = hostsFolder(await dataBasePathLater());
  const file = hostsFileIn(found, found?.drive === undefined ? null : await mapped(found.drive));
  return file === undefined ? undefined : readFile(file, 'utf8').catch(absentAsUndefined);
}
