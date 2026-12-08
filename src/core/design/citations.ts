// Project files the design tools cite, read only through the host's confinement rule (`platform.confinement`).
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { FileConfinement } from '../../platform/file-confinement';
import { resolveToCwd } from '../pi-session/tools/search-tools';
import { hasUnsafeWindowsSegment, isRelativeFilePath } from '../../shared/relative-path';

/** A cited source file is read up to this size. */
export const MAX_CITED_FILE_BYTES: number = 2 * 1024 * 1024;

/** A `file:line` reference split; undefined when it is not one. */
export function parseFileLine(ref: string): { file: string; line: number } | undefined {
  const colon = ref.lastIndexOf(':');
  if (colon <= 0) return undefined;
  const digits = ref.slice(colon + 1);
  if (!/^[1-9][0-9]{0,6}$/.test(digits)) return undefined;
  return { file: ref.slice(0, colon), line: Number(digits) };
}

/** The file and line reference `ref` cites: a `file:line`, else the whole of `ref` as a file unless `withLine`; undefined for none. */
export function citeOf(ref: string, withLine: boolean): { file: string; line?: number } | undefined {
  return parseFileLine(ref) ?? (withLine ? undefined : { file: ref });
}

/** `file` as a '/'-separated path relative to the working folder; undefined for an absolute or empty one. */
export function relativeProjectPath(file: string): string | undefined {
  const slashed = file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (slashed === '' || path.isAbsolute(slashed) || path.win32.isAbsolute(slashed) || slashed.startsWith('/')) return undefined;
  return slashed;
}

/**
 * The path below `cwd` that every confinement opens for project file `file`: undefined for a path it refuses unread, one that is
 * not relative, takes a `..`, `.` or drive, or on Windows names a device (`isRelativeFilePath`, `hasUnsafeWindowsSegment`).
 */
export function confinedProjectPath(file: string, cwd: string): string | undefined {
  const relative = relativeProjectPath(file);
  if (relative === undefined || !isRelativeFilePath(relative) || (process.platform === 'win32' && hasUnsafeWindowsSegment(relative))) return undefined;
  return path.resolve(cwd, relative);
}

/** Why ImportAsset takes no `path` `importAssetProjectPath` refuses. */
export const IMPORT_ASSET_PATH_REFUSAL = "ImportAsset's path names a project file relative to the working folder, written as it is named: no space around it, no leading @ or ~/, no URL, no drive and no :, and / between folders. Name a file outside the project with file.";

/**
 * The file ImportAsset's `path` names below working folder `cwd`, as the tool (which confines this path), the control-file gate
 * and the Read rules (`resolveToCwd`) all open it; undefined for a text they would read as different files (a space around it, a
 * leading `@` or `~/`, a file: URL, a Unicode space, a `\` off Windows, a `:`, which on Windows names a drive's folder or a file
 * stream) or for an absolute one.
 */
export function importAssetProjectPath(written: string, cwd: string): string | undefined {
  const relative = relativeProjectPath(written);
  // `resolveToCwd` decodes a file: URL, which no project path is, and may refuse it
  if (relative === undefined || written !== written.trim() || written.includes(':')) return undefined;
  const opened = resolveToCwd(written, cwd);
  return opened === path.resolve(cwd, relative) ? opened : undefined;
}

/**
 * Reads cited project files once each, confined to the chat's working folder, and only the ones in `opens` (`confinedProjectPath`),
 * the paths the call's permission check judged.
 */
export class ProjectFiles {
  private readonly lines = new Map<string, Promise<string[] | string>>();
  private readonly cwd: string;
  private readonly confinement: FileConfinement;
  private readonly opens: ReadonlySet<string>;

  constructor(cwd: string, confinement: FileConfinement, opens: Iterable<string>) {
    this.cwd = cwd;
    this.confinement = confinement;
    this.opens = new Set(opens);
  }

  /** The real path of project file `file`, or why it cannot be used. */
  async resolve(file: string): Promise<{ ok: true; path: string } | { ok: false; reason: string }> {
    const relative = relativeProjectPath(file);
    if (!relative) return { ok: false, reason: `${file} is not a path relative to the working folder` };
    const opened = confinedProjectPath(file, this.cwd);
    if (opened === undefined) return { ok: false, reason: `${file} is outside the working folder` };
    if (!this.opens.has(opened)) return { ok: false, reason: `${file} was not checked for this call, so it was not read` };
    const confined = await this.confinement.confineExisting(this.cwd, relative, 'withinProject');
    if (!confined.ok) {
      return { ok: false, reason: confined.reason === 'missing' ? `${file} does not exist` : confined.reason === 'outside' ? `${file} is outside the working folder` : `${file} could not be read` };
    }
    return { ok: true, path: confined.path };
  }

  /** The lines of project file `file`, or why it cannot be read. */
  readLines(file: string): Promise<string[] | string> {
    let pending = this.lines.get(file);
    if (!pending) {
      pending = this.read(file);
      this.lines.set(file, pending);
    }
    return pending;
  }

  private async read(file: string): Promise<string[] | string> {
    const resolved = await this.resolve(file);
    if (!resolved.ok) return resolved.reason;
    const stat = await fs.stat(resolved.path);
    if (!stat.isFile()) return `${file} is not a file`;
    if (stat.size > MAX_CITED_FILE_BYTES) return `${file} is larger than ${MAX_CITED_FILE_BYTES} bytes`;
    return (await fs.readFile(resolved.path, 'utf8')).split(/\r?\n/);
  }

  /** Why `ref` is not a `file:line` inside an existing project file, or undefined when it is. `withLine`: the line is required. */
  async checkRef(ref: string, withLine: boolean): Promise<string | undefined> {
    const cited = citeOf(ref, withLine);
    if (cited === undefined) return `${ref} is not a file:line reference`;
    const lines = await this.readLines(cited.file);
    if (typeof lines === 'string') return lines;
    if (cited.line !== undefined && cited.line > lines.length) return `${ref}: ${cited.file} has only ${lines.length} lines`;
    return undefined;
  }

  /** The text of cited line `ref`, or why there is none. */
  async lineText(ref: string): Promise<{ text: string } | { reason: string }> {
    const cited = citeOf(ref, true);
    if (cited?.line === undefined) return { reason: `${ref} is not a file:line reference` };
    const lines = await this.readLines(cited.file);
    if (typeof lines === 'string') return { reason: lines };
    if (cited.line > lines.length) return { reason: `${ref}: ${cited.file} has only ${lines.length} lines` };
    return { text: lines[cited.line - 1]! };
  }
}
