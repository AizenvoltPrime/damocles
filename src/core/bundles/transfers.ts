// Bundles held in memory while main moves them in chunks (docs/artifacts.md "Export and import"): exports main pulls, imports main
// pushes. Each holds at most a few of either, drops the one touched longest ago past that, and drops any left idle.
import { randomBytes } from 'node:crypto';
import type { LocalizedText } from '../../shared/localized-text';
import { BUNDLE_CHUNK_BYTES, BUNDLE_TRANSFER_IDLE_MS, MAX_BUNDLE_BYTES, MAX_HELD_EXPORTS, MAX_HELD_IMPORTS } from '../../shared/types/bundles';
import { l } from '../l10n';

export interface BundleTransfersDeps {
  readonly idleMs?: number;
}

interface Held {
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface HeldExport extends Held {
  readonly bytes: Uint8Array;
}

// receiving: chunks arrive; reading: its bytes were taken for a summary; prepared: the summary's reading is kept for the commit
type ImportStage<Prepared> = { readonly kind: 'receiving'; readonly chunks: Uint8Array[]; received: number } | { readonly kind: 'reading' } | { readonly kind: 'prepared'; readonly prepared: Prepared };

interface HeldImport<Prepared> extends Held {
  readonly size: number;
  stage: ImportStage<Prepared>;
}

const newId = (): string => randomBytes(16).toString('hex');

/** Exports and imports by id; `Prepared` is what an import keeps between its summary and its commit. */
export class BundleTransfers<Prepared> {
  private readonly idleMs: number;
  private readonly exports = new Map<string, HeldExport>();
  private readonly imports = new Map<string, HeldImport<Prepared>>();

  constructor(deps: BundleTransfersDeps = {}) {
    this.idleMs = deps.idleMs ?? BUNDLE_TRANSFER_IDLE_MS;
  }

  /** Holds `bytes` for main to pull in chunks. */
  offer(bytes: Uint8Array): { readonly transferId: string; readonly size: number } {
    const transferId = newId();
    this.hold(this.exports, transferId, { bytes, timer: undefined }, MAX_HELD_EXPORTS);
    return { transferId, size: bytes.length };
  }

  /** Chunk `index` of an export; undefined for an unknown or dropped id or an index past its end. */
  chunk(transferId: string, index: number): Uint8Array | undefined {
    const held = this.touch(this.exports, transferId);
    if (!held || !Number.isSafeInteger(index) || index < 0 || index * BUNDLE_CHUNK_BYTES >= held.bytes.length) return undefined;
    return held.bytes.subarray(index * BUNDLE_CHUNK_BYTES, (index + 1) * BUNDLE_CHUNK_BYTES);
  }

  end(transferId: string): void {
    this.drop(this.exports, transferId);
  }

  /** Starts an import of `size` bytes; refused for a size no bundle has. */
  startImport(size: number): { readonly importId: string } | { readonly refused: LocalizedText } {
    if (!Number.isSafeInteger(size) || size <= 0) return { refused: l('This file is not a zip archive.') };
    if (size > MAX_BUNDLE_BYTES) return { refused: l('This file is larger than {0} MB, the most Damocles reads.', String(MAX_BUNDLE_BYTES / 1024 / 1024)) };
    const importId = newId();
    this.hold(this.imports, importId, { size, stage: { kind: 'receiving', chunks: [], received: 0 }, timer: undefined }, MAX_HELD_IMPORTS);
    return { importId };
  }

  /**
   * Takes chunk `index`: chunks arrive in order, each but the last BUNDLE_CHUNK_BYTES long, never past the declared size. Any
   * other chunk drops the import; false then, and for an unknown id.
   */
  importChunk(importId: string, index: number, bytes: Uint8Array): boolean {
    const held = this.touch(this.imports, importId);
    if (!held) return false;
    const { stage } = held;
    const after = stage.kind === 'receiving' ? stage.received + bytes.length : Number.POSITIVE_INFINITY;
    if (stage.kind !== 'receiving' || index !== stage.chunks.length || bytes.length === 0 || bytes.length > BUNDLE_CHUNK_BYTES || after > held.size
      || (after < held.size && bytes.length !== BUNDLE_CHUNK_BYTES)) {
      this.drop(this.imports, importId);
      return false;
    }
    stage.chunks.push(bytes.slice());
    stage.received = after;
    return true;
  }

  /** An import's whole bytes, once: every declared byte arrived and nothing took them yet; undefined otherwise. */
  takeReceived(importId: string): Uint8Array | undefined {
    const held = this.touch(this.imports, importId);
    if (held?.stage.kind !== 'receiving' || held.stage.received !== held.size) return undefined;
    const whole = new Uint8Array(held.size);
    let at = 0;
    for (const chunk of held.stage.chunks) {
      whole.set(chunk, at);
      at += chunk.length;
    }
    held.stage = { kind: 'reading' };
    return whole;
  }

  /** Keeps what the import's summary read until its commit; nothing for an import dropped meanwhile. */
  prepared(importId: string, prepared: Prepared): void {
    const held = this.touch(this.imports, importId);
    if (held?.stage.kind === 'reading') held.stage = { kind: 'prepared', prepared };
  }

  /**
   * What the import's summary read, taking the import only when `accept` takes it; undefined for an unknown id, one not prepared
   * or one `accept` refuses, which stays held.
   */
  takePrepared<T extends Prepared>(importId: string, accept: (prepared: Prepared) => prepared is T): T | undefined {
    const held = this.imports.get(importId);
    if (held?.stage.kind !== 'prepared') return undefined;
    const { prepared } = held.stage;
    if (!accept(prepared)) return undefined;
    this.drop(this.imports, importId);
    return prepared;
  }

  cancel(importId: string): void {
    this.drop(this.imports, importId);
  }

  dispose(): void {
    for (const transferId of [...this.exports.keys()]) this.drop(this.exports, transferId);
    for (const importId of [...this.imports.keys()]) this.drop(this.imports, importId);
  }

  private hold<T extends Held>(map: Map<string, T>, id: string, held: T, max: number): void {
    for (const oldest of [...map.keys()].slice(0, Math.max(0, map.size - max + 1))) this.drop(map, oldest);
    map.set(id, held);
    this.touch(map, id);
  }

  /** The held entry, now the most recently touched, with its idle timer restarted. */
  private touch<T extends Held>(map: Map<string, T>, id: string): T | undefined {
    const held = map.get(id);
    if (!held) return undefined;
    map.delete(id);
    map.set(id, held);
    clearTimeout(held.timer);
    held.timer = setTimeout(() => this.drop(map, id), this.idleMs);
    held.timer.unref?.();
    return held;
  }

  private drop<T extends Held>(map: Map<string, T>, id: string): void {
    const held = map.get(id);
    if (!held) return;
    clearTimeout(held.timer);
    map.delete(id);
  }
}
