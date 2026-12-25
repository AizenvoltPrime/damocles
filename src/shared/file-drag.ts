// Files dragged from the desktop shell (Files tree, editor tabs, source control) to a chat composer or within Files. The shell
// sets the payload, the receiver parses it as untrusted input; core resolves and confines each path, so the payload names a
// project and relative paths, never a filesystem path.

import { isRelativeFilePath } from './relative-path';

export const FILE_DRAG_MIME = 'application/x-damocles-file';
// Files rows dragged to move or copy them; Files accepts a drop of this type only (plus OS files), never FILE_DRAG_MIME alone,
// so an editor tab or source control row dropped on Files stays a chat mention. Same payload shape as FILE_DRAG_MIME.
export const FILES_ROW_DRAG_MIME = 'application/x-damocles-files-row';

// Must stay equal to MAX_COPY_IN_PATHS in src/desktop/preload/shell-channels.ts.
export const MAX_FILE_DRAG_PATHS = 10_000;
// The DataTransfer string; a parsed payload's paths together never pass it, so it must stay <= MAX_COPY_IN_REQUEST_CHARS.
export const MAX_FILE_DRAG_CHARS: number = 64 * 1024 * 1024;
// Must stay equal to MAX_ID_LENGTH in src/desktop/preload/shell-channels.ts; the key may be a worktree's root key.
const MAX_PROJECT_KEY_LENGTH = 209;

export interface FileDragTarget {
  readonly projectKey: string;
  // '/' separated, relative to the project folder
  readonly relativePath: string;
}

export interface FileDragPayload {
  readonly projectKey: string;
  // '/' separated, relative to the project folder, in display order
  readonly relativePaths: readonly string[];
}

export function serializeFileDragPayload(payload: FileDragPayload): string {
  return JSON.stringify({ projectKey: payload.projectKey, relativePaths: payload.relativePaths });
}

/** The payload of a drop, or undefined when the string is not exactly a valid payload. */
export function parseFileDragPayload(raw: unknown): FileDragPayload | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_FILE_DRAG_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !Object.hasOwn(parsed, 'projectKey') || !Object.hasOwn(parsed, 'relativePaths')) return undefined;
  const record = parsed as Record<string, unknown>;
  return parseFileDragList(record['projectKey'], record['relativePaths']);
}

/** A project key and the paths a drop names, or undefined unless every path is valid, none twice, 1 to MAX_FILE_DRAG_PATHS of them. */
export function parseFileDragList(projectKey: unknown, relativePaths: unknown): FileDragPayload | undefined {
  if (!Array.isArray(relativePaths) || relativePaths.length === 0 || relativePaths.length > MAX_FILE_DRAG_PATHS) return undefined;
  const seen = new Set<string>();
  for (const relativePath of relativePaths as unknown[]) {
    const target = parseFileDragTarget(projectKey, relativePath);
    if (!target || seen.has(target.relativePath)) return undefined;
    seen.add(target.relativePath);
  }
  return { projectKey: projectKey as string, relativePaths: [...seen] };
}

/** A project key and relative path as a drop names them, or undefined when either is not a valid one. */
export function parseFileDragTarget(projectKey: unknown, relativePath: unknown): FileDragTarget | undefined {
  if (typeof projectKey !== 'string' || projectKey.length === 0 || projectKey.length > MAX_PROJECT_KEY_LENGTH) return undefined;
  if (!isRelativeFilePath(relativePath)) return undefined;
  return { projectKey, relativePath };
}
