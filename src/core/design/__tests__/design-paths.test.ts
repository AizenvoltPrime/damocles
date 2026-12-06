import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAMOCLES_DESIGNS_DIR } from '../../paths';
import { CASELESS } from '../../name-case';
import { designFolderOf, designStateDirOf, forkDesignId, isDesignerRelative, newDesignId } from '../design-paths';
import { designScreenOf, designsFolderAllowsWrite, isDesignerFile } from '../design-places';
import { designStateTokens } from '../../../shared/design-paths';
import { MAX_PAGE_FOLDER_ID_CHARS } from '../../../shared/page-folder-id';

const CHAT = '019a1b2c-3d4e-7f00-8a9b-0c1d2e3f4a5b';
const DESIGN = `${CHAT}.design`;

describe('designStateTokens', () => {
  it('splits a state list on ASCII whitespace, as HTML token lists and CSS ~= do', () => {
    expect(designStateTokens('default no-results')).toEqual(['default', 'no-results']);
    expect(designStateTokens('  default   empty\tloading\nerror\r\fdone ')).toEqual(['default', 'empty', 'loading', 'error', 'done']);
    expect(designStateTokens('')).toEqual([]);
    expect(designStateTokens(' \t\n')).toEqual([]);
    expect(designStateTokens(null)).toEqual([]);
  });

  it('keeps a non-ASCII space inside a token, since neither HTML nor CSS splits on it', () => {
    expect(designStateTokens('default\u00a0empty')).toEqual(['default\u00a0empty']);
  });
});

describe('design paths', () => {
  it('names a chat\'s own design <chat>.design, its folder <chat>/design and its state folder <chat>/.state/design', () => {
    expect(newDesignId(CHAT)).toBe(DESIGN);
    expect(designFolderOf(DESIGN)).toBe(path.join(DAMOCLES_DESIGNS_DIR, CHAT, 'design'));
    expect(designStateDirOf(DESIGN)).toBe(path.join(DAMOCLES_DESIGNS_DIR, CHAT, '.state', 'design'));
  });

  it('gives a fork its own design in its own chat folder, so a fork of a fork is no longer than a fork (PD-37)', () => {
    expect(forkDesignId('fork-session')).toBe('fork-session.design');
    expect(designFolderOf(forkDesignId('fork-session'))).toBe(path.join(DAMOCLES_DESIGNS_DIR, 'fork-session', 'design'));
  });

  it('refuses a chat id that cannot name a design folder', () => {
    for (const bad of ['a.b', '', '.x', 'con', 'a/b', 'x'.repeat(MAX_PAGE_FOLDER_ID_CHARS)]) {
      expect(() => newDesignId(bad), bad).toThrow(/cannot name a design folder/);
      expect(() => forkDesignId(bad), bad).toThrow(/cannot name a design folder/);
    }
  });

  it('refuses an old-shape id, and any id that is not <chat id>.<name>, before it becomes a path', () => {
    for (const bad of [
      'contacts-abcd1234', 'contacts-abcd1234-f12345678', CHAT, `${CHAT}.`, '.design', `${CHAT}.Design`, `${CHAT}.design.x`, `${CHAT}..design`,
      `${CHAT}.-design`, `${CHAT}.design-`, `${CHAT}.de_sign`, `${CHAT}.con`, `${CHAT}..state`, '..', '../x', 'a/b.design', 'a\\b.design',
      '.state', '', 'C:x.design', `${CHAT}.${'a'.repeat(65)}`, `${'c'.repeat(MAX_PAGE_FOLDER_ID_CHARS - 6)}.design`,
    ]) {
      expect(() => designFolderOf(bad), bad).toThrow(/Not a design folder id/);
      expect(() => designStateDirOf(bad), bad).toThrow(/Not a design folder id/);
    }
    const longest = `${'c'.repeat(MAX_PAGE_FOLDER_ID_CHARS - 7)}.design`;
    expect(designFolderOf(longest)).toBe(path.join(DAMOCLES_DESIGNS_DIR, 'c'.repeat(MAX_PAGE_FOLDER_ID_CHARS - 7), 'design'));
  });

  it('allows the designer only design.md, screens/<name>.html, shared/<name>.css and .js and files under variants/ (D65)', () => {
    for (const designer of ['design.md', 'screens/S1-contacts.html', 'variants/S1-a.html', 'variants/a/b.png', 'shared/base.css', 'shared/app.js', 'shared/.x.css']) {
      expect(isDesignerRelative(designer)).toBe(true);
    }
    for (const owned of ['manifest.json', 'decisions.md', 'inventory.json', 'tokens.css', 'assets/inter.woff2', 'references/R1.png', 'feedback/F1.json', 'screens/S1.journey.json', 'screens/S1.journey.spec.ts', 'notes/manifest.json', 'notes.txt', 'screens/a/b.html', 'screens/x.css', 'screens/.html', 'variants']) {
      expect(isDesignerRelative(owned)).toBe(false);
    }
  });

  it('allows exactly one plain segment ending in .css or .js below shared/, never a nested path, dot segment, alias or other type (D64, D65)', () => {
    for (const designer of ['SHARED/Base.CSS', 'Shared/app.Js']) expect(isDesignerRelative(designer)).toBe(CASELESS);
    for (const designer of ['shared/.base.css', 'screens/.draft.html']) expect(isDesignerRelative(designer), designer).toBe(true);
    for (const refused of [
      'shared', 'shared/', 'shared/.css', 'shared/.js', 'shared/a/b.css', 'shared/a/b.js', 'shared/./a.css', 'shared/../tokens.css', 'shared/..',
      'shared/a.css.', 'shared/a.css ', 'shared/a.css:x', 'shared/con.css', 'shared/nul.js', 'ſhared/a.css', 'shared/a.cſs', 'shared/a.mjs', 'shared/a.html',
      'shared/a.png', 'shared/a.json', 'shared/a.css/b', 'shared//a.css', 'x/shared/a.css',
    ]) {
      expect(isDesignerRelative(refused), refused).toBe(false);
    }
    const folder = designFolderOf(DESIGN);
    expect(isDesignerFile(folder, path.join(folder, 'shared', 'base.css'))).toBe(true);
    expect(isDesignerFile(folder, path.join(folder, 'shared', '..', 'tokens.css'))).toBe(false);
    expect(designsFolderAllowsWrite(path.join(folder, 'shared', 'app.js'))).toBe(true);
    expect(designsFolderAllowsWrite(path.join(folder, 'shared', 'nested', 'app.js'))).toBe(false);
  });

  it('refuses a `.`, `..` or `\\` segment, as isAgentArtifactRelative does', () => {
    for (const refused of ['variants/../manifest.json', 'variants/./a.png', 'variants/..', 'variants/.', 'variants/a\\..\\..\\manifest.json', 'screens\\a.html', 'variants/a\\b.png', './design.md']) {
      expect(isDesignerRelative(refused), refused).toBe(false);
    }
  });

  it('folds ASCII case alone, only where the file system compares names without case, and refuses a name Windows resolves elsewhere', () => {
    for (const variant of ['Design.MD', 'SCREENS/S1.HTML', 'Variants/x.png']) expect(isDesignerRelative(variant), variant).toBe(CASELESS);
    // APFS folds `ſ` to `s`, NTFS strips a trailing dot or space, and `:` opens a stream.
    for (const alias of ['deſign.md', 'ſcreens/S1.html', 'variantſ/x.png', 'design.md.', 'design.md ', 'screens/S1.html.', 'variants/CON', 'variants/lpt1.png', 'design.md:x', 'variants/a:b']) {
      expect(isDesignerRelative(alias)).toBe(false);
    }
    const folder = designFolderOf(DESIGN);
    expect(isDesignerFile(folder, path.join(folder, 'Design.MD'))).toBe(CASELESS);
    expect(isDesignerFile(folder, path.join(folder, 'Manifest.JSON'))).toBe(false);
    expect(isDesignerFile(folder, path.join(folder, 'ASSETS', 'x.png'))).toBe(false);
    expect(isDesignerFile(folder, path.join(folder, '..', 'other', 'design.md'))).toBe(false);
    expect(isDesignerFile(folder, path.join(folder, '..', '.state', 'design', 'link.json'))).toBe(false);
  });

  it('lets any chat write below the designs folder only a designer file of a design folder <chat>/<name>/ (D65)', () => {
    const folder = designFolderOf(DESIGN);
    const at = (...segments: string[]) => path.join(DAMOCLES_DESIGNS_DIR, ...segments);
    expect(designsFolderAllowsWrite(path.join(folder, 'design.md'))).toBe(true);
    expect(designsFolderAllowsWrite(path.join(folder, 'screens', 'x.html'))).toBe(true);
    expect(designsFolderAllowsWrite(path.join(folder, 'variants', 'a', 'b.png'))).toBe(true);
    expect(designsFolderAllowsWrite(at(CHAT, 'contacts-list-i0123abcd', 'screens', 'x.html'))).toBe(true);
    expect(designsFolderAllowsWrite(path.join(DAMOCLES_DESIGNS_DIR, '..', 'plans', 'x.md'))).toBe(true);
    for (const refused of [
      path.join(folder, 'decisions.md'),
      path.join(folder, 'manifest.json'),
      path.join(folder, 'screens', 'S1.journey.json'),
      at(CHAT, '.state', 'design', 'link.json'),
      at(CHAT, '.state', 'design', 'screens', 'x.html'),
      at(CHAT, '.state', 'design.md'),
      at(CHAT, '.STATE', 'design', 'design.md'),
      at(CHAT, 'design.md'),
      at(CHAT, 'screens', 'x.html'),
      at(CHAT),
      at('design.md'),
      at('.state', 'design.md'),
      DAMOCLES_DESIGNS_DIR,
      // an old-shape folder, odd case, 8.3 short names and names Windows resolves elsewhere
      at('contacts-abcd1234', 'design.md'),
      at('contacts-abcd1234', 'screens', 'x.html'),
      at(CHAT, 'DESIGN', 'design.md'),
      at(CHAT, 'Design', 'screens', 'x.html'),
      at(CHAT, 'DESIGN~1', 'design.md'),
      at('019A1B~1', 'design', 'design.md'),
      at(CHAT, 'con', 'design.md'),
      at(CHAT, 'design.', 'design.md'),
      at(CHAT, 'design ', 'design.md'),
      at(CHAT, 'design:x', 'design.md'),
      at('a.b', 'design', 'design.md'),
    ]) {
      expect(designsFolderAllowsWrite(refused), refused).toBe(false);
    }
  });
});

describe('designScreenOf', () => {
  it('names the design and screen of a <chat>/<name>/screens/<screen>.html below the designs folder, and nothing else', () => {
    const at = (...segments: string[]) => path.join(DAMOCLES_DESIGNS_DIR, ...segments);
    expect(designScreenOf(at(CHAT, 'design', 'screens', 'S1-home.html'))).toEqual({ designId: DESIGN, relPath: 'screens/S1-home.html' });
    expect(designScreenOf(at(CHAT, 'design', 'screens', 'S1.HTML'))).toEqual({ designId: DESIGN, relPath: 'screens/S1.HTML' });
    expect(designScreenOf(at(CHAT, 'design', 'design.md'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, 'design', 'variants', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, 'design', 'screens', 'nested', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, '.state', 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, '.state', 'design', 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at(CHAT, 'Design', 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at('contacts-abcd1234', 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at('.state', 'design', 'screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(at('screens', 'a.html'))).toBeUndefined();
    expect(designScreenOf(path.join(path.dirname(DAMOCLES_DESIGNS_DIR), 'other', CHAT, 'design', 'screens', 'a.html'))).toBeUndefined();
  });
});
