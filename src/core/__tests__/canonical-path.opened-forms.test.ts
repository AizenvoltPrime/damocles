import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { rgPath } from '@vscode/ripgrep';
import { openedForms, opensElsewhere } from '../canonical-path';

const win32 = process.platform === 'win32';

describe('openedForms off win32', () => {
  it.skipIf(win32)('is the path as written, since POSIX opens every name as written', () => {
    expect(openedForms('/x/ruled./c.txt.')).toEqual(['/x/ruled./c.txt.']);
    expect(opensElsewhere('/x/ruled./NUL')).toBe(false);
  });
});

// Each name is made through `\\?\`, beside the file Win32 would open instead, so the content tells which one a program read.
describe.runIf(win32)('openedForms against what the programs open (win32)', () => {
  let root: string;
  const namespaced = (relative: string): string => `\\\\?\\${path.join(root, relative)}`;
  const make = (relative: string, content: string): void => {
    fs.mkdirSync(path.dirname(namespaced(relative)), { recursive: true });
    fs.writeFileSync(namespaced(relative), `${content}\n`);
  };
  const SPELLINGS = ['ruled.\\c.txt', 'two..\\c.txt', 'sp \\c.txt', 'sd .\\c.txt', 'sd. \\c.txt', 'files\\f.txt.', 'files\\g.txt ', 'files\\h.txt. .'];

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-opened-forms-')));
    for (const [relative, content] of [
      ['ruled\\c.txt', 'ruled'], ['ruled.\\c.txt', 'ruled.'], ['two\\c.txt', 'two'], ['two.\\c.txt', 'two.'], ['two..\\c.txt', 'two..'],
      ['sp\\c.txt', 'sp'], ['sp \\c.txt', 'sp-space'], ['sd\\c.txt', 'sd'], ['sd .\\c.txt', 'sd-space-dot'], ['sd. \\c.txt', 'sd-dot-space'],
      ['files\\f.txt', 'f'], ['files\\f.txt.', 'f-dot'], ['files\\g.txt', 'g'], ['files\\g.txt ', 'g-space'], ['files\\h.txt', 'h'], ['files\\h.txt. .', 'h-dots'],
    ] as const) make(relative, content);
  });
  afterAll(() => fs.rmSync(namespaced(''), { recursive: true, force: true }));

  /** What a program printed of the file it opened, or what it reported. */
  const rgReads = (target: string): string => {
    const run = spawnSync(rgPath, ['--no-config', '--no-filename', '.', target], { encoding: 'utf8' });
    return run.status === 0 ? run.stdout.trim() : 'unreadable';
  };
  const contentAt = (target: string): string => {
    try {
      return fs.readFileSync(/^\\\\[?.]\\/.test(target) ? target : `\\\\?\\${target}`, 'utf8').trim();
    } catch {
      return 'unreadable';
    }
  };

  it('gives ripgrep\'s file as its last form, and Node\'s as its first', () => {
    for (const relative of SPELLINGS) {
      const written = path.join(root, relative);
      const forms = openedForms(written);
      expect({ relative, rg: rgReads(written) }).toEqual({ relative, rg: contentAt(forms[forms.length - 1]!) });
      expect({ relative, node: fs.readFileSync(written, 'utf8').trim() }).toEqual({ relative, node: contentAt(forms[0]!) });
      expect(openedForms(written, 'node')).toEqual([written]);
    }
  });

  it('opens a \\\\?\\ path as written for every program, and a \\\\.\\ path as Win32 rewrites it, Node included', () => {
    const literal = `\\\\?\\${path.join(root, 'ruled.', 'c.txt')}`;
    expect(rgReads(literal)).toBe('ruled.');
    expect(openedForms(literal)).toEqual([literal]);
    const device = `\\\\.\\${path.join(root, 'ruled.', 'c.txt')}`;
    expect(rgReads(device)).toBe('ruled');
    expect(fs.readFileSync(device, 'utf8').trim()).toBe('ruled');
    for (const opener of ['node', 'win32'] as const) expect(openedForms(device, opener)).toEqual([device, `\\\\.\\${path.join(root, 'ruled', 'c.txt')}`]);
  });

  it('opens a device name as the device, never another file, so it adds no form', () => {
    make('files\\NUL', 'nul-file');
    const target = path.join(root, 'files', 'NUL');
    expect(rgReads(target)).toBe('unreadable');
    expect(fs.readFileSync(target, 'utf8').trim()).toBe('nul-file');
    expect(openedForms(target)).toEqual([target]);
    expect(opensElsewhere(target)).toBe(true);
    expect(opensElsewhere(path.join(root, 'NUL', 'c.txt'))).toBe(false);
  });

  it('says which listed names a program opens elsewhere', () => {
    expect(SPELLINGS.filter((relative) => opensElsewhere(relative))).toEqual(['ruled.\\c.txt', 'sd .\\c.txt', 'files\\f.txt.', 'files\\g.txt ', 'files\\h.txt. .']);
    expect(opensElsewhere('ruled./c.txt')).toBe(true);
    expect(opensElsewhere('src\\a.ts')).toBe(false);
    expect(opensElsewhere(`\\\\?\\${path.join(root, 'ruled.', 'c.txt')}`)).toBe(false);
  });
});
