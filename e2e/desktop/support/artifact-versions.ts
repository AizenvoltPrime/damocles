import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

export type VersionSource = 'agent' | 'user' | 'restore' | 'import' | 'unrecorded';

/** One version of an artifact: its agent files by path (`index.html`, `assets/...`) and the manifest's other fields. */
export interface SeedVersion {
  readonly version: number;
  readonly tree: Readonly<Record<string, Buffer>>;
  readonly createdAt: number;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly source: VersionSource;
  readonly restoredFrom?: number;
}

export interface ManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface Manifest {
  readonly version: number;
  readonly files: readonly ManifestFile[];
  readonly chatId: string;
  readonly chatTitle: string;
  readonly source: VersionSource;
  readonly restoredFrom?: number;
}

export const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

const versionsFolder = (folder: string): string => path.join(folder, 'versions');
const objectsFolder = (folder: string): string => path.join(folder, 'versions', 'objects');

/** A manifest's file text as core writes it (compact JSON in core's key order, files sorted by path, a newline), so its size is core's. */
export function manifestText(seed: SeedVersion): string {
  const files = Object.keys(seed.tree).sort().map((file) => ({ path: file, sha256: sha256(seed.tree[file]!), bytes: seed.tree[file]!.length }));
  const restoredFrom = seed.restoredFrom === undefined ? {} : { restoredFrom: seed.restoredFrom };
  return `${JSON.stringify({ v: 1, version: seed.version, files, createdAt: seed.createdAt, chatId: seed.chatId, chatTitle: seed.chatTitle, source: seed.source, ...restoredFrom })}\n`;
}

/** The stored size of one file's object: core keeps each as `zlib.deflateSync` at the default level. */
export const objectSize = (raw: Buffer): number => deflateSync(raw).length;

/** Writes `seeds` into `folder`'s versions/ as core's store would: an object per distinct file, a manifest per version. */
export function seedVersions(folder: string, seeds: readonly SeedVersion[]): void {
  fs.mkdirSync(objectsFolder(folder), { recursive: true });
  for (const seed of seeds) {
    for (const raw of Object.values(seed.tree)) fs.writeFileSync(path.join(objectsFolder(folder), sha256(raw)), deflateSync(raw));
    fs.writeFileSync(path.join(versionsFolder(folder), `v${seed.version}.json`), manifestText(seed));
  }
}

/** The version numbers whose manifests are in `folder`'s versions/, lowest first. */
export function versionsOnDisk(folder: string): number[] {
  if (!fs.existsSync(versionsFolder(folder))) return [];
  return fs.readdirSync(versionsFolder(folder)).flatMap((name) => /^v(\d+)\.json$/.exec(name)?.[1] ?? []).map(Number).sort((a, b) => a - b);
}

export const readManifest = (folder: string, version: number): Manifest => JSON.parse(fs.readFileSync(path.join(versionsFolder(folder), `v${version}.json`), 'utf8')) as Manifest;

/** The raw bytes of the object a manifest names, inflated. */
export const storedObject = (folder: string, hash: string): Buffer => inflateSync(fs.readFileSync(path.join(objectsFolder(folder), hash)));

/** A version's files as path → sha256, read from its manifest. */
export const manifestTree = (folder: string, version: number): Record<string, string> => Object.fromEntries(readManifest(folder, version).files.map((file) => [file.path, file.sha256]));

/** `length` bytes that zlib cannot shrink, the same for the same `seed`, so an object's stored size is known before core sees it. */
export function noise(length: number, seed: string): Buffer {
  const blocks: Buffer[] = [];
  let block = createHash('sha256').update(seed).digest();
  for (let filled = 0; filled < length; filled += block.length) {
    blocks.push(block);
    block = createHash('sha256').update(block).digest();
  }
  return Buffer.concat(blocks).subarray(0, length);
}
