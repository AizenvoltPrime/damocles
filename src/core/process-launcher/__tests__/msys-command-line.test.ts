import { describe, expect, it } from 'vitest';
import { MSYS_GLOB_ARGUMENT_MAX, msysArguments, msysGlobs } from '../msys-command-line';

describe('msysGlobs, read as msys2-runtime environ.cc `parse_options` and `glob_init` read MSYS', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['noglob', false],
    ['glob', true],
    ['GLOB', true],
    ['NOGLOB', false],
    ['-glob', false],
    ['NoGlob:x', false],
    ['noglob:', false],
    // an empty value turns globbing off
    ['glob:', false],
    ['glob=', false],
    ['noglob "glob:"', false],
    ['glob:ignorecase', true],
    ['glob:IGNORECASEX', true],
    ['glob:foo', true],
    ['noglob "glob: "', true],
    ['noglob glob:"x y"', true],
    // the last glob word wins
    ['noglob glob', true],
    ['glob noglob', false],
    ['winsymlinks:nativestrict noglob', false],
    ['noglob\tdisable_pcon', false],
    // `=` before `:` names the value, so `glob:a` is no option
    ['noglob glob:a=b', false],
    ['noglob glob=a:b', true],
    ['glob:a=b noglob', false],
    // a quoted part may hold spaces and \" and ends the word at its closing quote
    ['"noglob"', false],
    ['"no"glob', true],
    ['noglob "x\\" glob"', false],
    ['xnoglob', true],
    ['no-glob', true],
    ['noglob,glob', true],
  ])('MSYS=%j globs: %s', (msys, globs) => {
    expect(msysGlobs(msys)).toBe(globs);
  });
});

describe('msysArguments', () => {
  it('quotes for glob with \\ escapes, and for noglob in quoted runs with no escapes', () => {
    const args = ['x"y', 'a\\b', '', "'"];
    expect(msysArguments(args, {})).toEqual(['"x\\"y"', '"a\\\\b"', '""', `"'"`]);
    expect(msysArguments(args, { MSYS: 'noglob' })).toEqual([`"x"'"'"y"`, '"a\\b"', '""', `"'"`]);
    expect(msysArguments(['"'], { MSYS: 'noglob' })).toEqual([`'"'`]);
  });

  it('reads MSYS from the block Node builds: the first of the names equal but for case, and only the exact name', () => {
    expect(msysArguments(['\\'], { Msys: 'noglob' })).toEqual(['"\\\\"']);
    expect(msysArguments(['\\'], { MSYS: 'noglob', Msys: 'glob' })).toEqual(['"\\"']);
    expect(msysArguments(['\\'], { msys: 'glob', MSYs: 'noglob' })).toEqual(['"\\\\"']);
    expect(msysArguments(['\\'], { MSYS: undefined, Msys: 'noglob' })).toEqual(['"\\\\"']);
  });

  it('refuses an argument past the most glob copies, counted in code points in a UTF-8 locale', () => {
    expect(MSYS_GLOB_ARGUMENT_MAX).toBe(8186);
    for (const arg of ['y'.repeat(8186), 'y'.repeat(8185) + '😀', '中'.repeat(8186), 'y'.repeat(8185) + '\uD800']) {
      expect(() => msysArguments([arg], {})).not.toThrow();
      expect(() => msysArguments([arg], { LANG: 'en_US.UTF-8' })).not.toThrow();
    }
    for (const arg of ['y'.repeat(8187), 'y'.repeat(8186) + '😀', '中'.repeat(8187)]) {
      expect(() => msysArguments(['-c', arg], {})).toThrow(expect.objectContaining({ code: 'E2BIG', message: expect.stringContaining('Argument 2') }));
    }
  });

  it('counts a non-ASCII character as five in any other locale, the most it can take there', () => {
    const fits = 'y'.repeat(8181) + 'é';
    const over = 'y'.repeat(8182) + 'é';
    for (const env of [{ LANG: 'C' }, { LANG: 'en_US.ISO-8859-1' }, { LANG: 'en_US' }, { LC_ALL: 'C', LANG: 'en_US.UTF-8' }, { LC_CTYPE: 'ja_JP.SJIS' }]) {
      expect(() => msysArguments([fits], env)).not.toThrow();
      expect(() => msysArguments([over], env)).toThrow(expect.objectContaining({ code: 'E2BIG' }));
      expect(() => msysArguments(['y'.repeat(8186)], env)).not.toThrow();
    }
    // LC_ALL, then LC_CTYPE, then LANG, an empty one skipped
    expect(() => msysArguments([over], { LC_ALL: '', LC_CTYPE: 'C.UTF-8', LANG: 'C' })).not.toThrow();
    expect(() => msysArguments([over], { LC_ALL: 'C.utf8@cjknarrow' })).not.toThrow();
  });

  it('passes an argument of any length when the runtime does not glob', () => {
    expect(() => msysArguments(['y'.repeat(20_000)], { MSYS: 'noglob' })).not.toThrow();
  });
});
