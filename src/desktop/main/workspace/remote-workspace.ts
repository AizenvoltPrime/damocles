import type { Disposable } from '../../../platform/disposable';
import { EDITOR_CONFIRM_DOCUMENT_BYTES } from '../../../shared/types/messages';
import { authorityKeyOfProject, targetFolderKeyOf } from '../../../shared/project-location';
import type { Endpoint } from '../../core-protocol/endpoint';
import type { StreamChannel } from '../../../remote/mux';
import { abandonStream, streamBytes, writeBytes } from '../../../remote/tunnel-pipe';
import { exactBytes } from '../../../core/served-pages/preview-reader';
import type { Confined, LinkRefusal, LinkRule, Project } from '../../local-services/confine';
import type { PtyHostExit, PtyHostProcess } from '../../workspace/host-starters';
import type { ClientToWorkspace, Links, WireClashesResult, WireFileBytes, WireIdentity, WireTransferEntry, WorkspaceToClient } from '../../workspace/messages';
import type { ClashesResult, FileStamp, TransferEntry } from '../../workspace/transfer-ops';
import type { FileBytes } from '../../../core/file-bytes';
import type { EntryIdentity, WatchEvent } from '../../workspace/file-system';
import type { ProjectWorkspace } from '../../workspace/project-workspace';
import type { SearchRunSink } from '../../workspace/search/search-runner';
import type { FileListingSink } from '../../workspace/quick-open-listing';
import type { ProjectFileLocation } from '../../workspace/search/types';
import type { NotConnectedError } from './workspaces';

// the daemon answers files.watch only once the watch is ready
export const WATCH_READY_FEATURE = 'files.watchReady';
// what a transfer to or from a host needs its daemon to list: files.walk to files.removeFolder and their bulk streams,
// files.makeLink's within, files.verifyLink and files.makeFolder's mode
export const TRANSFER_FEATURES: readonly string[] = ['files.transfer', 'files.makeLinkWithin', 'files.verifyLink', 'files.folderMode'];

export function carriesTransfers(features: readonly string[]): boolean {
  return TRANSFER_FEATURES.every((feature) => features.includes(feature));
}

/** A transfer method of a host whose daemon does not list TRANSFER_FEATURES; nothing was sent. */
export class TransfersUnsupportedError extends Error {
  override readonly name = 'TransfersUnsupportedError';
  readonly authorityKey: string;

  constructor(authorityKey: string) {
    super(`The Damocles server on ${authorityKey} does not carry file transfers`);
    this.authorityKey = authorityKey;
  }
}

// files.readFileRange with its answer's resolvedPath and folder, which a preview's deny list needs
export const RANGED_READS_FEATURE = 'files.readFileRange.resolvedPath';

/** files.readFileRange or files.readOutsideRange on a host whose daemon does not list its feature; nothing was sent. */
export class RangedReadsUnsupportedError extends Error {
  override readonly name = 'RangedReadsUnsupportedError';
  readonly authorityKey: string;

  constructor(authorityKey: string) {
    super(`The Damocles server on ${authorityKey} does not read byte ranges`);
    this.authorityKey = authorityKey;
  }
}

// files.readOutsideRange; never one of OUTSIDE_FILES_FEATURES, so a daemon without it still opens files outside its projects
export const OUTSIDE_RANGED_READS_FEATURE = 'files.readOutsideRange';

// the stamp on every answer of files.readFileRange and files.readOutsideRange; a daemon without it answers none
export const RANGE_STAMPS_FEATURE = 'files.readRange.stamp';

// files.resolveOutside, files.readOutside and files.writeOutside
export const OUTSIDE_FILES_FEATURE = 'files.outside';

/** A daemon whose core answers sessionFiles.write and whose workspace reports and refuses session files. */
export const SESSION_FILES_FEATURE = 'sessionFiles';
export const READ_OUTSIDE_LIMIT_FEATURE = 'files.readOutsideLimit';

// A file outside every project may be a session file, which only a daemon that reports and refuses session files opens, and
// may be over the editor's confirm size, which only a daemon that takes readOutside's limit reads whole.
export const OUTSIDE_FILES_FEATURES: readonly string[] = [OUTSIDE_FILES_FEATURE, SESSION_FILES_FEATURE, READ_OUTSIDE_LIMIT_FEATURE];

export function carriesOutsideFiles(features: readonly string[]): boolean {
  return OUTSIDE_FILES_FEATURES.every((feature) => features.includes(feature));
}

/** A method for a file outside every project of a host whose daemon does not list OUTSIDE_FILES_FEATURES; nothing was sent. */
export class OutsideFilesUnsupportedError extends Error {
  override readonly name = 'OutsideFilesUnsupportedError';
  readonly authorityKey: string;

  constructor(authorityKey: string) {
    super(`The Damocles server on ${authorityKey} does not open files outside its projects`);
    this.authorityKey = authorityKey;
  }
}

// files.listOutside
export const OUTSIDE_LISTING_FEATURE = 'files.listOutside';

/** A typed folder's listing on a host whose daemon does not list OUTSIDE_LISTING_FEATURE; nothing was sent. */
export class ListingUnsupportedError extends Error {
  override readonly name = 'ListingUnsupportedError';
  readonly authorityKey: string;

  constructor(authorityKey: string) {
    super(`The Damocles server on ${authorityKey} does not list folders outside its projects`);
    this.authorityKey = authorityKey;
  }
}

// project-path requests confined under throughLinks when they carry links: 'follow', and quickOpen.list and search.run's
// walk through links under followLinks
export const LINKS_FEATURE = 'files.links';
const FOLLOW: Links = { links: 'follow' };

// quickOpen.list and search.run with the walk's ignore switches and overrides, which the host's walk process lists
export const WALK_FEATURES: readonly string[] = ['quickOpen.walk', 'search.walk'];

export function carriesWalks(features: readonly string[]): boolean {
  return WALK_FEATURES.every((feature) => features.includes(feature));
}

// a daemon that walks without links; one that cannot walk fails its search instead
export function walksWithoutLinks(features: readonly string[]): boolean {
  return carriesWalks(features) && !features.includes(LINKS_FEATURE);
}

export interface RemoteWorkspaceDeps {
  // the workspace channel's endpoint, whose results and events its tables parse before they arrive here
  readonly endpoint: Endpoint<ClientToWorkspace, WorkspaceToClient>;
  readonly authorityKey: string;
  // the native folder key of the project a terminal starts in, for control.listRuns; undefined outside every project
  readonly projectOfCwd: (cwd: string) => string | undefined;
  // the connection ended; a terminal host's exit names it
  readonly onClose: (listener: (reason: string) => void) => Disposable;
  // what a request fails with once the connection closed, its localized message naming the host
  readonly notConnected: () => NotConnectedError;
  // the daemon's welcome lists WATCH_READY_FEATURE; without it a watch's ready settles at once
  readonly watchReady: boolean;
  // the daemon lists TRANSFER_FEATURES; without it every transfer method throws TransfersUnsupportedError before sending
  readonly transfers: boolean;
  // the daemon lists RANGED_READS_FEATURE; without it readFileRange throws RangedReadsUnsupportedError before sending
  readonly rangedReads: boolean;
  // the daemon lists OUTSIDE_RANGED_READS_FEATURE; without it readOutsideRange throws RangedReadsUnsupportedError before sending
  readonly outsideRangedReads: boolean;
  // the daemon lists RANGE_STAMPS_FEATURE; a ranged read's stamp passes on only then, and is then required
  readonly rangeStamps: boolean;
  // the daemon lists OUTSIDE_FILES_FEATURES; without them every outside method throws OutsideFilesUnsupportedError before sending
  readonly outside: boolean;
  // the daemon lists OUTSIDE_LISTING_FEATURE; without it listOutside throws ListingUnsupportedError before sending
  readonly listing: boolean;
  // the daemon lists LINKS_FEATURE; without it a throughLinks request it answers outside answers refusal 'oldDaemon', and a
  // listing or search asked to follow links is sent without followLinks
  readonly links: boolean;
  // the daemon lists WALK_FEATURES; without them a Quick Open listing ends with no files and a search with searchUnsupported's
  // localized message, before sending
  readonly walks: boolean;
  readonly searchUnsupported: () => string;
  // a stream for a transfer's bytes, held until its reader subscribes
  readonly openStream: () => StreamChannel;
  readonly log: (line: string) => void;
}

// Whether a ranged read's answer is exactly the span asked for, clamped to the file as the host clamps it.
function answersRange(offset: number, length: number, read: { readonly size: number; readonly offset: number; readonly length: number }): boolean {
  const start = offset < 0 ? Math.max(0, read.size + offset) : Math.min(offset, read.size);
  return read.offset === start && read.length === Math.min(length, read.size - start);
}

// A ranged read's stamp as this client takes it: none unless the daemon lists RANGE_STAMPS_FEATURE, and then 'missing' when
// the answer leaves it out.
function takenStamp(rangeStamps: boolean, stamp: FileStamp | undefined): { readonly stamp?: FileStamp } | 'missing' {
  if (!rangeStamps) return {};
  return stamp ? { stamp } : 'missing';
}

// a listing's or entry operation's answer, whose refusal names a link on its path
type Refusable = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly refusal?: LinkRefusal };

const asBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const toWireIdentity = (identity: EntryIdentity): WireIdentity => ({ dev: identity.dev.toString(), ino: identity.ino.toString(), birthtimeNs: identity.birthtimeNs.toString() });
const fromWireIdentity = (identity: WireIdentity): EntryIdentity => ({ dev: BigInt(identity.dev), ino: BigInt(identity.ino), birthtimeNs: BigInt(identity.birthtimeNs) });
const fromWireEntry = (entry: WireTransferEntry): TransferEntry => ({ ...entry, identity: fromWireIdentity(entry.identity) });
const fromWireClashes = (found: WireClashesResult): ClashesResult => (found.ok ? {
  ok: true,
  clashes: found.clashes.map((clash) => clash && { name: clash.name, kind: clash.kind, ...(clash.identity ? { identity: fromWireIdentity(clash.identity) } : {}) }),
  ...(found.folder ? { folder: fromWireIdentity(found.folder) } : {}),
} : found);

// More bytes than the read asked for are refused as the local read refuses a file over the limit.
function fromWireBytes(read: WireFileBytes, limitBytes: number): FileBytes {
  if (read.kind !== 'bytes') return read;
  if (read.bytes.byteLength > limitBytes) return { kind: 'tooLarge', bytes: read.bytes.byteLength };
  return { ...read, bytes: asBuffer(read.bytes) };
}

/**
 * The ProjectWorkspace of one authority over its connection's `workspace` channel. Project keys cross as the target's own
 * folder keys (docs/invariants.md "Remote daemon and wire"): this client strips the authority prefix on the way out, maps an answer
 * back to a project it sent, and refuses a key of any other authority. Streams are events keyed by the run and watch ids it
 * allocates.
 */
export function createRemoteWorkspace(deps: RemoteWorkspaceDeps): ProjectWorkspace {
  const { endpoint, authorityKey } = deps;

  const native = (projectKey: string): string => {
    const folderKey = targetFolderKeyOf(projectKey);
    if (folderKey === undefined || authorityKeyOfProject(projectKey) !== authorityKey) throw new Error(`The project key ${projectKey} is not on ${authorityKey}`);
    return folderKey;
  };
  const toWire = (project: Project): Project => ({ key: native(project.key), fsPath: project.fsPath, name: project.name });
  const locationToWire = (location: ProjectFileLocation): ProjectFileLocation => ({ ...location, projectKey: native(location.projectKey) });

  let closed = false;
  // a request on a closed connection, or one it closes under, fails as the host not being connected, never with the close reason
  const call: typeof endpoint.request = (method, params, signal) => {
    if (closed) return Promise.reject(deps.notConnected());
    return endpoint.request(method, params, signal).catch((err: unknown) => {
      throw closed ? deps.notConnected() : err;
    });
  };

  // a daemon without a request ends the connection as a violation, so nothing is sent to one that does not list it
  const requireTransfers = (): void => {
    if (closed) throw deps.notConnected();
    if (!deps.transfers) throw new TransfersUnsupportedError(authorityKey);
  };
  const requireOutside = (): void => {
    if (closed) throw deps.notConnected();
    if (!deps.outside) throw new OutsideFilesUnsupportedError(authorityKey);
  };
  const transferStream = (): StreamChannel => {
    requireTransfers();
    return deps.openStream();
  };

  let nextId = 1;
  const watches = new Map<number, (event: WatchEvent) => void>();
  const searches = new Map<number, SearchRunSink>();
  const listings = new Map<number, FileListingSink>();
  const report = (what: string) => (err: unknown): void => deps.log(`[remote] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);

  endpoint.onEvent('files.watchEvent', ({ watchId, kind, path }) => watches.get(watchId)?.({ kind, path }));
  endpoint.onEvent('search.event', ({ runId, event }) => searches.get(runId)?.event(event));
  endpoint.onEvent('search.dropped', ({ runId }) => searches.get(runId)?.dropped());
  endpoint.onEvent('search.end', ({ runId, end }) => {
    const sink = searches.get(runId);
    searches.delete(runId);
    sink?.end(end);
  });
  endpoint.onEvent('quickOpen.files', ({ runId, files }) => listings.get(runId)?.files(files));
  endpoint.onEvent('quickOpen.end', ({ runId, error }) => {
    const sink = listings.get(runId);
    listings.delete(runId);
    sink?.end(error);
  });
  // a run still going when the connection ends ends with it
  deps.onClose((reason) => {
    closed = true;
    for (const sink of searches.values()) sink.end({ error: `The connection to the host ended: ${reason}` });
    for (const sink of listings.values()) sink.end(`The connection to the host ended: ${reason}`);
    searches.clear();
    listings.clear();
    watches.clear();
  });

  // Every answer to a request confined under throughLinks passes here. An older daemon drops links and stays strict, so its
  // outside may be a link it cannot follow and reads as oldDaemon; it cannot say why, so its refusal of a link onto a share
  // reads as oldDaemon too. walk and terminals.linkKind carry no refusal: an older daemon's outside stays a failed walk and no
  // link.
  const linked = async <R extends Refusable>(asking: Promise<R>): Promise<R> => {
    const answer: Refusable = await asking;
    if (!answer.ok && !deps.links && answer.reason === 'outside') return { ok: false, reason: 'outside', refusal: 'oldDaemon' } as R;
    return answer as R;
  };
  const confined = async (rule: LinkRule, asking: Promise<Confined>): Promise<Confined> => (rule === 'throughLinks' ? linked(asking) : asking);
  const linksOf = (rule: LinkRule): Links => (rule === 'throughLinks' ? { links: 'follow' } : {});

  // Every method but confineExisting, confineMissing and readFileRange asks for throughLinks, as the local workspace confines.
  return {
    files: {
      confineExisting: async (project, relativePath, rule, opts = {}) => confined(rule, call('files.confineExisting', { project: toWire(project), relativePath, ...linksOf(rule), ...(opts.spell ? { spell: opts.spell } : {}) })),
      confineMissing: async (project, relativePath, rule) => confined(rule, call('files.confineMissing', { project: toWire(project), relativePath, ...linksOf(rule) })),
      entry: async (project, relativePath) => {
        const entry = await linked(call('files.entry', { project: toWire(project), relativePath, ...FOLLOW }));
        if (!entry.ok) return entry;
        const { identity } = entry;
        return { ...entry, identity: { dev: BigInt(identity.dev), ino: BigInt(identity.ino), birthtimeNs: BigInt(identity.birthtimeNs) } };
      },
      // the answer names one of the projects sent, never one the daemon makes up
      projectOfPath: async (projects, target) => {
        const found = await call('files.projectOfPath', { projects: projects.map(toWire), target });
        const project = found && projects.find((candidate) => native(candidate.key) === found.project.key);
        return found && project && { project, relativePath: found.relativePath, path: found.path };
      },
      realpath: (target) => call('files.realpath', { target }),
      read: async (filePath, limitBytes) => fromWireBytes(await call('files.read', { path: filePath, ...(limitBytes !== undefined ? { limitBytes } : {}) }), limitBytes ?? EDITOR_CONFIRM_DOCUMENT_BYTES),
      writeInPlace: async (project, location, bytes) => call('files.writeInPlace', { project: toWire(project), location: locationToWire(location), bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...FOLLOW }),
      readHostSettings: async () => {
        const { path, read } = await call('files.readHostSettings', {});
        return { path, read: read.kind === 'outside' ? read : fromWireBytes(read, EDITOR_CONFIRM_DOCUMENT_BYTES) };
      },
      writeHostSettings: (bytes) => call('files.writeHostSettings', { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) }),
      resolveOutside: async (target) => {
        requireOutside();
        return call('files.resolveOutside', { target });
      },
      readOutside: async (filePath, limitBytes) => {
        requireOutside();
        const read = await call('files.readOutside', { path: filePath, ...(limitBytes !== undefined ? { limitBytes } : {}) });
        return read.kind === 'outside' ? read : fromWireBytes(read, limitBytes ?? EDITOR_CONFIRM_DOCUMENT_BYTES);
      },
      readOutsideRange: async (filePath, offset, length) => {
        if (closed) throw deps.notConnected();
        if (!deps.outsideRangedReads) throw new RangedReadsUnsupportedError(authorityKey);
        const stream = deps.openStream();
        const read = await call('files.readOutsideRange', { path: filePath, stream: stream.id, offset, length }).catch((err: unknown) => {
          stream.end();
          throw err;
        });
        if (!read.ok) {
          stream.end();
          if (read.reason === 'notAFile') return { ok: false, reason: 'notAFile', folder: read.folder === true };
          if (read.reason === 'sessionFile') return { ok: false, reason: 'sessionFile' };
          return { ok: false, reason: read.reason, ...(read.code !== undefined ? { code: read.code } : {}) };
        }
        const stamp = takenStamp(deps.rangeStamps, read.stamp);
        if (!answersRange(offset, length, read) || stamp === 'missing') {
          abandonStream(stream);
          deps.log(`[remote] ${authorityKey} answered a read of ${length} bytes from ${offset} with ${read.length} bytes from ${read.offset} of ${read.size}${stamp === 'missing' ? ' and no stamp' : ''}`);
          return { ok: false, reason: 'failed' };
        }
        return { ok: true, size: read.size, offset: read.offset, length: read.length, resolvedPath: read.resolvedPath, ...stamp, chunks: exactBytes(streamBytes(stream), read.length) };
      },
      writeOutside: async (filePath, bytes) => {
        requireOutside();
        return call('files.writeOutside', { path: filePath, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
      },
      listOutside: async (folder, prefix) => {
        if (closed) throw deps.notConnected();
        if (!deps.listing) throw new ListingUnsupportedError(authorityKey);
        return call('files.listOutside', { folder, prefix });
      },
      createEntry: async (project, relativeDir, name, kind) => linked(call('files.createEntry', { project: toWire(project), relativeDir, name, kind, ...FOLLOW })),
      renameEntry: async (project, relativePath, newName) => linked(call('files.renameEntry', { project: toWire(project), relativePath, newName, ...FOLLOW })),
      deleteEntry: async (project, relativePath, confirmed) => linked(call('files.deleteEntry', { project: toWire(project), relativePath, confirmed: toWireIdentity(confirmed), ...FOLLOW })),
      trash: (entryPath) => call('files.trash', { path: entryPath }),
      isDirectory: (target, signal) => call('files.isDirectory', { target }, signal),
      mtimes: (folder, relativePaths) => call('files.mtimes', { folder, relativePaths }),
      browse: (folder) => call('files.browse', { folder }),
      // pages pulled one request at a time; an early return ends the walk on the host
      walk: (project, relativePath) => ({
        [Symbol.asyncIterator]: () => {
          const walkId = nextId++;
          let started = false;
          let done = false;
          return {
            next: async () => {
              if (done) return { done: true, value: undefined };
              requireTransfers();
              const page = started ? await call('files.walkNext', { walkId }) : await call('files.walk', { walkId, project: toWire(project), relativePath, ...FOLLOW });
              started = true;
              if (page.done) done = true;
              if (page.entries.length === 0 && page.done) return { done: true, value: undefined };
              return { done: false, value: page.entries.map(fromWireEntry) };
            },
            return: async () => {
              if (started && !done) await call('files.walkEnd', { walkId });
              done = true;
              return { done: true, value: undefined };
            },
          };
        },
      }),
      clashes: async (project, relativeDir, names) => {
        requireTransfers();
        return linked(call('files.clashes', { project: toWire(project), relativeDir, names, ...FOLLOW }).then(fromWireClashes));
      },
      // the bytes go out on their own stream within its credit while the host writes them; a source that throws or a signal that
      // aborts (a cancel) ends the stream short, which the host answers by removing its part
      receiveFile: async (project, relativeDir, name, source, options, signal) => {
        const stream = transferStream();
        const answer = linked(call('files.receiveFile', { project: toWire(project), relativeDir, name, stream: stream.id, ...options, ...FOLLOW }));
        const sent = writeBytes(stream, source, signal).then(() => undefined, (err: unknown) => err);
        const result = await answer.finally(() => stream.end());
        const thrown = await sent;
        if (thrown !== undefined) throw thrown;
        return result;
      },
      readFile: async (project, relativePath) => {
        const stream = transferStream();
        const read = await linked(call('files.readFile', { project: toWire(project), relativePath, stream: stream.id, ...FOLLOW })).catch((err: unknown) => {
          stream.end();
          throw err;
        });
        if (!read.ok) {
          stream.end();
          return read;
        }
        return { ok: true, size: read.size, chunks: streamBytes(stream) };
      },
      readFileRange: async (project, relativePath, offset, length, preview) => {
        if (closed) throw deps.notConnected();
        if (!deps.rangedReads) throw new RangedReadsUnsupportedError(authorityKey);
        const stream = transferStream();
        const read = await call('files.readFileRange', { project: toWire(project), relativePath, stream: stream.id, offset, length, ...(preview ? { preview } : {}) }).catch((err: unknown) => {
          stream.end();
          throw err;
        });
        if (!read.ok) {
          stream.end();
          return read.reason === 'notAFile' ? { ok: false, reason: 'notAFile', folder: read.folder === true } : { ok: false, reason: read.reason, ...(read.code !== undefined ? { code: read.code } : {}) };
        }
        const stamp = takenStamp(deps.rangeStamps, read.stamp);
        if (!answersRange(offset, length, read) || read.resolvedPath === undefined || stamp === 'missing') {
          abandonStream(stream);
          deps.log(`[remote] ${authorityKey} answered a read of ${length} bytes from ${offset} with ${read.length} bytes from ${read.offset} of ${read.size}${read.resolvedPath === undefined ? ' and no resolved path' : ''}${stamp === 'missing' ? ' and no stamp' : ''}`);
          return { ok: false, reason: 'failed' };
        }
        return { ok: true, size: read.size, offset: read.offset, length: read.length, resolvedPath: read.resolvedPath, ...stamp, chunks: exactBytes(streamBytes(stream), read.length) };
      },
      // a signal that aborts sends the request's cancel, which stops the host's copy and removes its part
      copy: async (from, relativePath, to, toDir, name, replace, signal) => {
        requireTransfers();
        return linked(call('files.copy', { from: toWire(from), relativePath, to: toWire(to), toDir, name, replace, ...FOLLOW }, signal));
      },
      move: async (from, relativePath, to, toDir, name, replace, signal) => {
        requireTransfers();
        return linked(call('files.move', { from: toWire(from), relativePath, to: toWire(to), toDir, name, replace, ...FOLLOW }, signal));
      },
      makeFolder: async (project, relativeDir, name, mode) => {
        requireTransfers();
        return linked(call('files.makeFolder', { project: toWire(project), relativeDir, name, ...(mode !== undefined ? { mode } : {}), ...FOLLOW }));
      },
      makeLink: async (project, relativeDir, name, target, replace, within) => {
        requireTransfers();
        return linked(call('files.makeLink', { project: toWire(project), relativeDir, name, target, replace, ...(within !== undefined ? { within } : {}), ...FOLLOW }));
      },
      verifyLink: async (project, relativePath, within) => {
        requireTransfers();
        return linked(call('files.verifyLink', { project: toWire(project), relativePath, within, ...FOLLOW }));
      },
      removeFolder: async (project, relativePath, confirmed) => {
        requireTransfers();
        return linked(call('files.removeFolder', { project: toWire(project), relativePath, confirmed: toWireIdentity(confirmed), ...FOLLOW }));
      },
      watch: (base, glob, listener) => {
        const watchId = nextId++;
        watches.set(watchId, listener);
        const watched = call('files.watch', { watchId, base, glob }).catch((err: unknown) => {
          watches.delete(watchId);
          report(`watching ${base}`)(err);
        });
        return {
          ready: deps.watchReady ? watched : Promise.resolve(),
          dispose: () => {
            if (!watches.delete(watchId)) return;
            call('files.unwatch', { watchId }).catch(report(`unwatching ${base}`));
          },
        };
      },
    },
    tree: {
      list: async (project, relativeDir, excludes) => linked(call('tree.list', { project: toWire(project), relativeDir, excludes, ...FOLLOW })),
    },
    search: {
      run: (cwd, request, sink) => {
        const runId = nextId++;
        searches.set(runId, sink);
        const { followLinks: _followLinks, ...unlinked } = request.walk;
        const walk = deps.links ? request.walk : unlinked;
        const sent = deps.walks ? call('search.run', { runId, cwd, match: request.match, pattern: request.pattern, walk }) : Promise.reject(new Error(deps.searchUnsupported()));
        sent.catch((err: unknown) => {
          if (!searches.delete(runId)) return;
          sink.end({ error: err instanceof Error ? err.message : String(err) });
        });
        return {
          kill: () => {
            if (searches.delete(runId)) call('search.kill', { runId }).catch(report('stopping a search'));
          },
        };
      },
    },
    quickOpen: {
      list: (root, { ignore, followLinks }, excludes, sink) => {
        const runId = nextId++;
        listings.set(runId, sink);
        if (!deps.walks) {
          void Promise.resolve().then(() => {
            if (listings.delete(runId)) sink.end();
          });
        } else {
          call('quickOpen.list', { runId, root, ignore, ...(followLinks && deps.links ? { followLinks: true } : {}), excludes }).catch((err: unknown) => {
            if (!listings.delete(runId)) return;
            sink.end(err instanceof Error ? err.message : String(err));
          });
        }
        return {
          kill: () => {
            if (listings.delete(runId)) call('quickOpen.kill', { runId }).catch(report('stopping a file listing'));
          },
        };
      },
    },
    format: {
      resolve: (root, file, untrusted) => call('format.resolve', { root, file, untrusted }),
      format: async (target, request) => call('format.format', { target: { key: native(target.key), root: target.root }, request }),
      retain: (projectKeys) => {
        call('format.retain', { projectKeys: projectKeys.filter((key) => authorityKeyOfProject(key) === authorityKey).map(native) }).catch(report('keeping the formatter hosts'));
      },
      release: async (projectKey) => call('format.release', { projectKey: native(projectKey) }),
      running: async (projectKey) => call('format.running', { projectKey: native(projectKey) }),
      // the daemon keeps a host only while some connection retains it
      dispose: () => {
        call('format.retain', { projectKeys: [] }).catch(report('releasing the formatter hosts'));
      },
    },
    terminals: {
      startHost: () => remotePtyHost(deps),
      detectProfiles: async () => [...(await call('terminals.detectProfiles', {}))],
      environment: async (locale) => ({ ...(await call('terminals.environment', { locale })) }),
      injection: async (request) => {
        const injected = await call('terminals.injection', { request });
        return injected && { args: [...injected.args], env: { ...injected.env } };
      },
      list: () => call('terminals.list', {}),
      windowsBuild: () => call('terminals.windowsBuild', {}),
      linkKind: async (project, relativePath) => call('terminals.linkKind', { project: toWire(project), relativePath, ...FOLLOW }),
    },
  };
}

// The daemon's terminals as one client's pty host: posts become terminals.post, killAll, shutdown and kill detach this client,
// and its terminals outlive the connection.
function remotePtyHost(deps: RemoteWorkspaceDeps): PtyHostProcess {
  const { endpoint } = deps;
  const messageListeners = new Set<(message: unknown) => void>();
  const exitListeners = new Set<(exit: PtyHostExit) => void>();
  const subscriptions: Disposable[] = [];
  let ended: PtyHostExit | undefined;
  const end = (exit: PtyHostExit): void => {
    if (ended) return;
    ended = exit;
    for (const subscription of subscriptions.splice(0)) subscription.dispose();
    for (const listener of [...exitListeners]) listener(exit);
  };
  subscriptions.push(
    endpoint.onEvent('terminals.message', ({ message }) => {
      for (const listener of [...messageListeners]) listener(message);
    }),
    endpoint.onEvent('terminals.hostExit', (exit) => end(exit)),
  );
  // last: a connection that already closed calls this at once, which ends the host before it is returned
  subscriptions.push(deps.onClose((reason) => end({ code: 1, reason: `disconnected: ${reason}`, error: null })));
  const detach = (): void => {
    if (!ended) endpoint.emit('terminals.detach', {});
  };
  return {
    postMessage: (request) => {
      if (ended) return;
      if (request.type === 'killAll' || request.type === 'shutdown') {
        detach();
        return;
      }
      const projectKey = request.type === 'spawn' ? deps.projectOfCwd(request.cwd) : undefined;
      endpoint.emit('terminals.post', { request, ...(projectKey !== undefined ? { projectKey } : {}) });
    },
    onMessage: (listener) => { messageListeners.add(listener); },
    // a listener that comes after the end hears it at once
    onExit: (listener) => {
      if (ended) listener(ended);
      else exitListeners.add(listener);
    },
    kill: () => {
      detach();
      end({ code: 0, reason: 'detached', error: null });
    },
  };
}
