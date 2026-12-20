// A temp file's name beside the file it becomes, so the rename onto it never crosses a volume. A leaf module of Node built-ins:
// tsconfig.desktop-preload.json compiles artifact-session.ts, which imports it, and cannot compile save-file.ts.
import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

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
