// `node scripts/zip-list.ts <zip>` prints the zip's entry names, one per line, as `unzip -Z1` does. It uses Node built-ins only,
// since Git for Windows 2.56.1(2) no longer ships unzip and the Alpine legs' host installs no node_modules.
import { readFileSync } from 'node:fs';
import { zipEntryNames } from './server-archive.ts';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/zip-list.ts <zip>');
  process.exit(1);
}
process.stdout.write(zipEntryNames(readFileSync(file)).map((name) => `${name}\n`).join(''));
