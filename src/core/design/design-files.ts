// The design folder files core writes (PD-26): manifest.json and decisions.md, and the folder's content hash and listing.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { DesignCheckIssue, DesignFidelity, DesignFileInfo, DesignStatus } from '../../shared/types/design';
import { currentDecisions, replacedBy, type DesignDecisionRecord } from './design-entries';
import type { ScreenJourney } from './journey';
import { SCREEN_FILE } from '../../shared/design-paths';
import { DECISIONS_FILE, isDesignerRelative, MANIFEST_FILE, MAX_DESIGN_FILES, SCREENS_DIR, SHARED_DIR } from './design-paths';
import type { DesignVersionFile, DesignVersionFiles, DesignVersionRecord } from './design-state';
import { folderContentHash, listFolderFiles, MAX_SERVED_FILE_BYTES, readFolderFile, sha256Of, withFolderWrite, writeJsonAtomic, writeTextAtomic, type ContentStore } from '../page-folders';

export interface ManifestScreen {
  readonly id: string;
  readonly file: string;
  readonly contentHash: string;
  readonly check: { readonly errors: number; readonly warnings: readonly Pick<DesignCheckIssue, 'rule' | 'element' | 'message' | 'more'>[] };
  /** The latest DesignCheck at widths (FULL), at the folder's content hash then; the issues are in the state folder's checks/. */
  readonly widthCheck?: { readonly contentHash: string; readonly widths: readonly number[]; readonly errors: number; readonly warnings: number };
  /** The latest DesignScreenshot of the screen, at the folder's content hash then. */
  readonly screenshot?: { readonly contentHash: string; readonly widths: readonly number[] };
  /** An interactive design's journey for the screen, or DesignCheck's waiver (PD-21); absent where no journey gate applies. */
  readonly journey?: ScreenJourney;
}

export interface DesignManifest {
  readonly schemaVersion: 1;
  readonly designId: string;
  readonly plan: string | null;
  readonly fidelity: DesignFidelity | null;
  readonly status: DesignStatus;
  readonly version: number | null;
  readonly screens: readonly ManifestScreen[];
  readonly updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Every regular file below design folder `folder` (`listFolderFiles`); throws past `MAX_DESIGN_FILES`. */
export function listDesignFiles(folder: string): Promise<DesignFileInfo[]> {
  return listFolderFiles(folder, MAX_DESIGN_FILES);
}

/** Every screen file, `screens/<name>.html` as the folder spells it, sorted; a screen argument names one of these exactly. */
export async function listScreenFiles(folder: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(folder, SCREENS_DIR), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && SCREEN_FILE.test(`${SCREENS_DIR}/${entry.name}`)).map((entry) => `${SCREENS_DIR}/${entry.name}`).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Page `relPath` (`isDesignPreviewPath`) as the folder spells it, matched case-blind with an exact match first: a screen as
 * `listScreenFiles` lists it, a variant page by the names the folders on its path hold. Undefined when there is none.
 */
export async function pageAsSpelled(folder: string, relPath: string): Promise<string | undefined> {
  const segments = relPath.split('/');
  const blind = (name: string): string => name.toLowerCase();
  if (blind(segments[0]!) === SCREENS_DIR) {
    const screens = await listScreenFiles(folder);
    return screens.find((screen) => screen === relPath) ?? screens.find((screen) => blind(screen) === blind(relPath));
  }
  const spelled: string[] = [];
  for (const segment of segments) {
    let names: string[];
    try {
      names = await fs.readdir(path.join(folder, ...spelled));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
      throw err;
    }
    const name = names.includes(segment) ? segment : names.find((candidate) => blind(candidate) === blind(segment));
    if (name === undefined) return undefined;
    spelled.push(name);
  }
  return spelled.join('/');
}

/** Every shared file, `shared/<name>.css` or `shared/<name>.js` as the folder spells it (`isDesignerRelative`), sorted. */
export async function listSharedFiles(folder: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(path.join(folder, SHARED_DIR), { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && isDesignerRelative(`${SHARED_DIR}/${entry.name}`)).map((entry) => `${SHARED_DIR}/${entry.name}`).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

const outsideContent = (relPath: string): boolean => relPath === MANIFEST_FILE || relPath === DECISIONS_FILE;

/** The folder's content: every file but manifest.json and decisions.md, which status and decisions rebuild (PD-24). */
export function designContentHash(folder: string): Promise<string> {
  return folderContentHash(folder, MAX_DESIGN_FILES, outsideContent);
}

/** `designContentHash` of the files `files` names, as the folder lists them. */
export function contentHashOf(files: Readonly<Record<string, DesignVersionFile>>): string {
  const hash = createHash('sha256');
  for (const relPath of Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) hash.update(`${relPath}\0${files[relPath]!.sha256}\n`);
  return hash.digest('hex');
}

/** `bytes` as a version names it. */
export const versionFileOf = (bytes: Uint8Array): DesignVersionFile => ({ sha256: sha256Of(bytes), bytes: bytes.length });

/**
 * Puts every file of the folder's content into `store` through the confined read and answers each one's hash and size and their
 * content hash, `designContentHash`'s formula; stores nothing when the content hash is no longer `expectedHash`. Throws for a
 * file the read refuses (a link, another hard link, past 16 MiB).
 */
export async function storeDesignFiles(folder: string, store: ContentStore, expectedHash: string): Promise<DesignVersionFiles> {
  const read = await readContentFiles(folder);
  // a folder that moved since the probe stores nothing
  if (contentHashOf(read) !== expectedHash) return { contentHash: contentHashOf(read), files: read };
  const files: Record<string, DesignVersionFile> = {};
  for await (const file of designContentFiles(folder)) files[file.path] = { sha256: await store.put(file.bytes), bytes: file.bytes.length };
  return { contentHash: contentHashOf(files), files };
}

/** `designContentHash` through the confined read a version stores its files with, so a file it cannot keep fails here first. */
export async function versionContentHash(folder: string): Promise<string> {
  return contentHashOf(await readContentFiles(folder));
}

async function readContentFiles(folder: string): Promise<Record<string, DesignVersionFile>> {
  const files: Record<string, DesignVersionFile> = {};
  for await (const file of designContentFiles(folder)) files[file.path] = versionFileOf(file.bytes);
  return files;
}

/** Each file of the folder's content, `designContentHash`'s, read one at a time through the confined read; throws for one it refuses. */
export async function* designContentFiles(folder: string): AsyncGenerator<{ readonly path: string; readonly bytes: Buffer }> {
  for (const file of await listDesignFiles(folder)) {
    if (outsideContent(file.path)) continue;
    const read = await readFolderFile(folder, file.path, MAX_SERVED_FILE_BYTES);
    if (read.kind !== 'file') throw new Error(`The design file ${path.join(folder, file.path)} cannot be read as part of a version (${read.kind})`);
    yield { path: file.path, bytes: read.bytes };
  }
}

// The design id is the folder's, never the stored copy, which a checkpoint restore can bring back from another id.
function manifestOf(value: unknown, designId: string): DesignManifest | undefined {
  if (!isRecord(value) || value['schemaVersion'] !== 1) return undefined;
  const { plan, fidelity, status, version, screens, updatedAt } = value;
  if (plan !== null && typeof plan !== 'string') return undefined;
  if (fidelity !== null && fidelity !== 'static' && fidelity !== 'interactive') return undefined;
  if (status !== 'draft' && status !== 'finished') return undefined;
  if (version !== null && typeof version !== 'number') return undefined;
  if (!Array.isArray(screens) || typeof updatedAt !== 'string') return undefined;
  return { ...(value as unknown as DesignManifest), designId };
}

/** The folder's manifest, or a new draft one when there is none yet. Throws for a manifest that does not parse. */
export async function readManifest(folder: string, designId: string): Promise<DesignManifest> {
  const file = path.join(folder, MANIFEST_FILE);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { schemaVersion: 1, designId, plan: null, fidelity: null, status: 'draft', version: null, screens: [], updatedAt: new Date().toISOString() };
  }
  const manifest = manifestOf(JSON.parse(text) as unknown, designId);
  if (!manifest) throw new Error(`${file} is not a design manifest`);
  return manifest;
}

// Inside the folder's write lane.
async function changeManifest(folder: string, designId: string, change: (current: DesignManifest) => Omit<DesignManifest, 'updatedAt'>): Promise<DesignManifest> {
  const next: DesignManifest = { ...change(await readManifest(folder, designId)), updatedAt: new Date().toISOString() };
  await writeJsonAtomic(path.join(folder, MANIFEST_FILE), next);
  return next;
}

/** Drops screen file `file`'s manifest entry; the caller holds the folder's write lane. */
export async function dropManifestScreen(folder: string, designId: string, file: string): Promise<void> {
  await changeManifest(folder, designId, (current) => ({ ...current, screens: current.screens.filter((screen) => screen.file !== file) }));
}

/** Replaces manifest.json with what `change` makes of it, in the folder's write lane, so each update reads what the last wrote. */
export function updateManifest(folder: string, designId: string, change: (current: DesignManifest) => Omit<DesignManifest, 'updatedAt'>): Promise<DesignManifest> {
  return withFolderWrite(folder, () => changeManifest(folder, designId, change));
}

/**
 * Sets the manifest's version to `latest`, the state folder's (PD-24), after the folder's files came back from a checkpoint:
 * finished only while the folder holds that version's content, else a draft.
 */
export async function syncManifestVersion(folder: string, designId: string, latest: DesignVersionRecord | undefined): Promise<DesignManifest> {
  const finished = latest !== undefined && (await designContentHash(folder)) === latest.contentHash;
  return updateManifest(folder, designId, (current) => ({ ...current, version: latest?.version ?? null, status: finished ? 'finished' : 'draft' }));
}

/**
 * A designer write after a finished version: the manifest turns draft and keeps that version, so the design reads as an edit of
 * it. True when the status changed.
 */
export async function markDesignEdited(folder: string, designId: string): Promise<boolean> {
  if ((await readManifest(folder, designId)).status !== 'finished') return false;
  let edited = false;
  await updateManifest(folder, designId, (current) => {
    edited = current.status === 'finished';
    return { ...current, status: 'draft' };
  });
  return edited;
}

/** The Fidelity question's option labels, which the designer is told to offer; only an answer that is one of them sets the fidelity. */
export const FIDELITY_OPTION_LABELS: Readonly<Record<DesignFidelity, string>> = { static: 'Static mockup', interactive: 'Interactive prototype' };

/** The fidelity the latest current decision titled Fidelity chose: the option whose label it is, case-blind; null for any other answer. */
export function fidelityOf(decisions: readonly Pick<DesignDecisionRecord, 'id' | 'title' | 'chosen' | 'replaces'>[]): DesignFidelity | null {
  const decision = [...currentDecisions(decisions)].reverse().find((candidate) => candidate.title.trim().toLowerCase() === 'fidelity');
  if (!decision) return null;
  const chosen = decision.chosen.trim().toLowerCase();
  return (Object.keys(FIDELITY_OPTION_LABELS) as DesignFidelity[]).find((fidelity) => FIDELITY_OPTION_LABELS[fidelity].toLowerCase() === chosen) ?? null;
}

const DECISIONS_NOTICE = '<!-- Generated by Damocles from the design chat\'s decisions. Edits here are overwritten. -->';

function decisionSection(decision: DesignDecisionRecord, lines: readonly string[]): string {
  return [
    `## ${decision.id} · ${decision.title}`,
    '',
    `- Chosen: ${decision.chosen}`,
    `- Rejected: ${decision.rejected.length > 0 ? decision.rejected.join('; ') : 'none'}`,
    `- Source: ${decision.source.kind}${decision.source.ref ? ` (${decision.source.ref})` : ''}`,
    ...(decision.reference ? [`- Reference: ${decision.reference}`] : []),
    `- Files: ${decision.files.length > 0 ? decision.files.join(', ') : 'none'}`,
    ...lines,
  ].join('\n');
}

/** How a prompt names decisions.md to a chat that reads it; describes `decisionsMarkdown`'s layout. */
export const DECISIONS_FILE_NOTE = 'decisions.md (the current decisions, then the replaced ones, which no longer apply)';

/** decisions.md: a generated-file notice, the current decisions in branch order, then the replaced ones as history. */
export function decisionsMarkdown(decisions: readonly DesignDecisionRecord[]): string {
  const by = replacedBy(decisions);
  const current = decisions.filter((decision) => !by.has(decision.id)).map((decision) => decisionSection(decision, [
    ...(decision.replaces?.length ? [`- Replaces: ${decision.replaces.join(', ')}`] : []),
    ...(decision.stillHolds?.length ? [`- Holds alongside: ${decision.stillHolds.join(', ')}`] : []),
    ...(decision.conflictCheck === 'unchecked' ? ['- Not checked for conflicts with other decisions'] : []),
    ...(decision.conflicts ?? []).map((flag) => `- Conflict: ${flag.kind} ${flag.id} (${flag.reason})`),
  ]));
  const history = decisions.filter((decision) => by.has(decision.id)).map((decision) => decisionSection(decision, [`- Replaced by: ${by.get(decision.id)!}`]));
  return [
    DECISIONS_NOTICE,
    '',
    '# Current decisions',
    '',
    ...(current.length > 0 ? [current.join('\n\n')] : ['No decisions yet.']),
    ...(history.length > 0 ? ['', '# History', '', history.join('\n\n')] : []),
    '',
  ].join('\n');
}

/** Rebuilds decisions.md and the manifest's fidelity from `decisions`; the caller holds the folder's write lane. */
export async function rewriteDecisions(folder: string, designId: string, decisions: readonly DesignDecisionRecord[]): Promise<void> {
  await writeTextAtomic(path.join(folder, DECISIONS_FILE), decisionsMarkdown(decisions));
  const fidelity = fidelityOf(decisions);
  await changeManifest(folder, designId, (current) => ({ ...current, fidelity }));
}

/** Rebuilds decisions.md and the manifest's fidelity in the folder's write lane, from the decisions `decisions` reads there (PD-15). */
export function writeDecisions(folder: string, designId: string, decisions: readonly DesignDecisionRecord[] | (() => readonly DesignDecisionRecord[])): Promise<void> {
  return withFolderWrite(folder, () => rewriteDecisions(folder, designId, typeof decisions === 'function' ? decisions() : decisions));
}
