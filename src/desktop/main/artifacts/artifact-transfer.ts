// Bundle and page bytes between this computer and a chat's core (docs/artifacts.md "Export and import"): an export lands only
// at the path a Save dialog answered, through a temp file in that folder and a rename; an import reads a local file that passed
// the bundle path rule, in chunks, through a handle whose identity is the checked file's.
import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry } from '../../../core/config/json-config-write';
import { checkConfigPath } from '../../../core/config/local-config-path';
import type { LocalizedText } from '../../../shared/localized-text';
import { isAbsoluteOn, isUncOrDevicePath } from '../../../shared/project-location';
import { BUNDLE_CHUNK_BYTES, bundleKindOfFile, isTransferId, type BundleImportStart } from '../../../shared/types/bundles';

// a path as long as Windows' extended form allows
export const MAX_BUNDLE_PATH_CHARS = 32_767;

/** A local file the bundle path rule accepted: its path, its kind by extension, and the identity lstat saw. */
export interface BundleFile {
  readonly path: string;
  readonly kind: 'artifact' | 'design';
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Why the rule refused a path: not an absolute local path, a Windows share, not a bundle's name, no such entry, or no regular file (a link included). */
export type BundleFileRefusal = 'notPath' | 'share' | 'notBundleName' | 'missing' | 'notFile';

/** An export core holds: its id and size as core answered them, which main checks before the first chunk. */
export interface ExportHandle {
  readonly transferId: string;
  readonly size: number;
}

/** The chunk calls of the core that holds an export. */
export interface ExportWire {
  readonly chunk: (transferId: string, index: number) => Promise<{ readonly bytes: Uint8Array } | undefined>;
  readonly end: (transferId: string) => Promise<void>;
}

/** The upload calls of the core that imports into a chat. */
export interface ImportWire {
  readonly importStart: (size: number) => Promise<BundleImportStart>;
  readonly importChunk: (importId: string, index: number, bytes: Uint8Array) => Promise<boolean>;
  readonly importCancel: (importId: string) => Promise<void>;
}

/** An upload's end: every byte reached core, core refused the size, or core dropped the import at a chunk. */
export type UploadOutcome = { readonly importId: string } | { readonly refused: LocalizedText } | { readonly dropped: true };

export interface ArtifactTransferDeps {
  readonly platform: NodeJS.Platform;
  readonly log: (line: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// a file name's bound: 255 UTF-16 units on Windows, 255 bytes of UTF-8 elsewhere
const MAX_NAME_SIZE = 255;

/** A fresh `.<name>.<12 hex>.part` path beside `filePath`, its name part cut between code points so the whole name fits MAX_NAME_SIZE. */
export function tempPathBeside(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const suffix = `.${randomBytes(6).toString('hex')}.part`;
  const sizeOf = (text: string): number => (platform === 'win32' ? text.length : Buffer.byteLength(text));
  let room = MAX_NAME_SIZE - sizeOf(`.${suffix}`);
  let name = '';
  for (const char of path.basename(filePath)) {
    room -= sizeOf(char);
    if (room < 0) break;
    name += char;
  }
  return path.join(path.dirname(filePath), `.${name}${suffix}`);
}

export class ArtifactTransfer {
  private readonly deps: ArtifactTransferDeps;

  constructor(deps: ArtifactTransferDeps) {
    this.deps = deps;
  }

  /**
   * The bundle path rule for a dropped file, a file the OS opened and a command-line argument: an absolute local path (on
   * Windows a drive path, never a share, a device or a stream, and no folder on it a link onto one), whose name has a bundle
   * extension, naming a regular file as lstat sees it, so a link as the file itself is refused and never followed.
   */
  async bundleFile(candidate: unknown): Promise<BundleFile | BundleFileRefusal> {
    const { platform } = this.deps;
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > MAX_BUNDLE_PATH_CHARS || candidate.includes('\0')) return 'notPath';
    if (!isAbsoluteOn({ os: platform }, candidate)) return 'notPath';
    // a share or a device path is never opened outside a project (docs/invariants.md "Desktop host")
    if (platform === 'win32' && isUncOrDevicePath(candidate)) return 'share';
    const name = (platform === 'win32' ? path.win32 : path.posix).basename(candidate);
    // on Windows `a:b.damocles-artifact` names a stream of the file `a`
    if (platform === 'win32' && name.includes(':')) return 'notPath';
    const kind = bundleKindOfFile(name);
    if (kind === undefined) return 'notBundleName';
    let stat;
    try {
      // read from local link data alone, before anything opens the path; a drive letter mapped onto a share is the drive's own
      if (platform === 'win32' && (await checkConfigPath(path.win32.parse(candidate).root, path.win32.dirname(candidate))) !== 'ok') return 'share';
      stat = await fs.lstat(candidate, { bigint: true });
    } catch (err) {
      // the code alone: an fs error's message repeats the path unquoted
      this.deps.log(`[bundles] ${JSON.stringify(candidate)} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'no code'})`);
      return 'missing';
    }
    if (!stat.isFile()) return 'notFile';
    return { path: candidate, kind, dev: stat.dev, ino: stat.ino };
  }

  /** Reads `file` in BUNDLE_CHUNK_BYTES chunks into a new import of core's; a failed read cancels the import and throws. */
  async upload(file: BundleFile, wire: ImportWire): Promise<UploadOutcome> {
    const handle = await this.openChecked(file);
    try {
      const size = Number((await handle.stat({ bigint: true })).size);
      const started = await wire.importStart(size);
      if ('refused' in started) return started;
      const { importId } = started;
      try {
        for (let index = 0, offset = 0; offset < size; index++) {
          const bytes = new Uint8Array(Math.min(BUNDLE_CHUNK_BYTES, size - offset));
          await readFully(handle, bytes, offset);
          if (!(await wire.importChunk(importId, index, bytes))) return { dropped: true };
          offset += bytes.byteLength;
        }
      } catch (err) {
        await wire.importCancel(importId).catch((cancelErr: unknown) => this.deps.log(`[bundles] cancelling import ${importId} failed: ${errorText(cancelErr)}`));
        throw err;
      }
      return { importId };
    } finally {
      await handle.close();
    }
  }

  /** Pulls every chunk of an export into `filePath`, which a Save dialog answered, through a temp file and a rename; ends the export always. */
  async saveExport(handle: ExportHandle, maxBytes: number, wire: ExportWire, filePath: string): Promise<void> {
    await this.receive(handle, maxBytes, wire, (sink) => this.writeThroughTemp(filePath, sink));
  }

  /** Pulls every chunk of an export into memory; ends the export always. */
  async readExport(handle: ExportHandle, maxBytes: number, wire: ExportWire): Promise<Uint8Array> {
    let bytes = new Uint8Array(0);
    let offset = 0;
    await this.receive(handle, maxBytes, wire, async (chunks) => {
      // allocated only once receive checked the size
      bytes = new Uint8Array(handle.size);
      for await (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    });
    return bytes;
  }

  /** Writes `bytes` to `filePath`, which a Save dialog answered, through a temp file and a rename. */
  async saveBytes(filePath: string, bytes: Uint8Array): Promise<void> {
    await this.writeThroughTemp(filePath, async function* () {
      yield bytes;
    }());
  }

  // Core is another trust domain: its id and size are checked, and each chunk must be exactly the size its index implies.
  private async receive(handle: ExportHandle, maxBytes: number, wire: ExportWire, consume: (chunks: AsyncIterable<Uint8Array>) => Promise<void>): Promise<void> {
    const { transferId, size } = handle;
    if (!isTransferId(transferId)) throw new Error('Core answered an export with a malformed id');
    try {
      if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) throw new Error(`Core answered an export of ${String(size)} bytes, outside 1 to ${maxBytes}`);
      const count = Math.ceil(size / BUNDLE_CHUNK_BYTES);
      await consume(async function* () {
        for (let index = 0; index < count; index++) {
          const answer = await wire.chunk(transferId, index);
          if (!answer) throw new Error(`The export ended before its chunk ${index + 1} of ${count}`);
          const expected = Math.min(BUNDLE_CHUNK_BYTES, size - index * BUNDLE_CHUNK_BYTES);
          if (!(answer.bytes instanceof Uint8Array) || answer.bytes.byteLength !== expected) throw new Error(`Core answered chunk ${index + 1} of the export with a wrong size`);
          yield answer.bytes;
        }
      }());
    } finally {
      await wire.end(transferId).catch((err: unknown) => this.deps.log(`[bundles] ending export ${transferId} failed: ${errorText(err)}`));
    }
  }

  // The temp file sits beside the target, so the rename never crosses a volume; a failure removes it and leaves the target as it was.
  private async writeThroughTemp(filePath: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
    const temp = tempPathBeside(filePath, this.deps.platform);
    try {
      const out = await fs.open(temp, 'wx');
      try {
        // writeFile loops until every byte is written; write() answers a short count, not an error, on a full disk
        for await (const chunk of chunks) await out.writeFile(chunk);
      } finally {
        await out.close();
      }
      await renameWithRetry(temp, filePath);
    } catch (err) {
      await fs.rm(temp, { force: true }).catch((rmErr: unknown) => this.deps.log(`[bundles] removing ${JSON.stringify(temp)} failed: ${errorText(rmErr)}`));
      throw err;
    }
  }

  // The handle must be the regular file the rule saw: a file swapped for another (a link included) since the lstat is refused.
  private async openChecked(file: BundleFile): Promise<fs.FileHandle> {
    const handle = await fs.open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino) throw new Error(`${file.path} changed after it was checked`);
      return handle;
    } catch (err) {
      await handle.close();
      throw err;
    }
  }
}

async function readFully(handle: fs.FileHandle, into: Uint8Array, position: number): Promise<void> {
  for (let filled = 0; filled < into.byteLength;) {
    const { bytesRead } = await handle.read(into, filled, into.byteLength - filled, position + filled);
    if (bytesRead === 0) throw new Error('The file ended before its size');
    filled += bytesRead;
  }
}
