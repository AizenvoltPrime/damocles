import { describe, expect, it } from 'vitest';
import { mayExpandWildcards, windowsWildcard } from '../windows-wildcard';

// Each row was observed with `cmd /c type "<folder>\<pattern>"` in a folder holding auth.json (short name AUTH~1.JSO) and zzz.txt.
describe('windowsWildcard', () => {
  it('matches what Windows gave for a name, by its long or short name', () => {
    for (const pattern of ['a*h.json', 'a?th.json', 'auth.json?', 'auth.*', 'a*h.json.', 'a*h.json ', '*.jso', 'AUTH~1.*', 'a<.json', '<.jso', 'aut>.json', 'auth.j>>>>', 'AUTH.JSON', '*']) {
      expect(windowsWildcard(pattern)('auth.json'), pattern).toBe(true);
    }
  });

  it('matches no name Windows gave none for where no reading allows it', () => {
    for (const pattern of ['b*.json', 'auth.txt', 'a[u]th.json', 'z*', '?zth.json']) {
      expect(windowsWildcard(pattern)('auth.json'), pattern).toBe(false);
    }
  });

  it('reads a short name\'s number and hash as any', () => {
    expect(windowsWildcard('SETTIN~2.JSO')('settings.local.json')).toBe(true);
    expect(windowsWildcard('SE1A2B~1.JSO')('settings.local.json')).toBe(true);
    expect(windowsWildcard('MCP~1.*')('.mcp.json')).toBe(true);
    expect(windowsWildcard('DAMOCL~1')('.damocles')).toBe(true);
    expect(windowsWildcard('XAMOCL~1')('.damocles')).toBe(false);
  });

  it('gives the same answer for a name after many others pushed its short names out of the cache', () => {
    const match = windowsWildcard('AUTH~1.*');
    expect(match('auth.json')).toBe(true);
    for (let k = 0; k < 5000; k++) match(`name-${k}.txt`);
    expect(match('auth.json')).toBe(true);
    expect(match('zuth.json')).toBe(false);
  });

  it('matches a dot name with `*`, which Windows does not hide', () => {
    expect(windowsWildcard('*')('.damocles')).toBe(true);
    expect(windowsWildcard('.d*')('.damocles')).toBe(true);
  });
});

describe('mayExpandWildcards', () => {
  it('keeps the literal reading for a program known to pass its arguments as written', () => {
    for (const name of ['git', 'node', 'python', 'rg', 'C:\\Program Files\\Git\\cmd\\git.exe', 'certutil.exe']) expect(mayExpandWildcards(name, 'bash'), name).toBe(false);
    for (const name of ['find', 'cat', 'tar', 'sort', '/usr/bin/tar']) expect(mayExpandWildcards(name, 'bash'), name).toBe(false);
  });

  it('reads a program that expands, or is not known to leave it alone, as one that may', () => {
    for (const name of ['findstr', 'xcopy', 'more.com', 'some-tool', '/c/Windows/System32/tar.exe']) expect(mayExpandWildcards(name, 'bash'), name).toBe(true);
    // outside Git Bash, `tar` and `find` are Windows' own programs
    expect(mayExpandWildcards('tar', 'powershell')).toBe(true);
    expect(mayExpandWildcards('tar', 'cmd')).toBe(true);
  });
});
