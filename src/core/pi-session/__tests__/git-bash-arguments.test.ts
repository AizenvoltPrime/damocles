import { describe, expect, it } from 'vitest';
import { argumentKept, msysArgument } from '../git-bash-arguments';
import { gitBashNamespace, mountTable } from '../git-bash-mounts';
import { GIT_FSTAB } from './git-bash-fixture';

const ROOT = 'C:\\Program Files\\Git';
const TEMP = 'C:\\Users\\ASTEFA~1\\AppData\\Local\\Temp';
const namespace = gitBashNamespace(mountTable(ROOT, GIT_FSTAB, ''), TEMP);
const converted = (arg: string): string | undefined => msysArgument(arg, (posix) => namespace.argument(posix))?.text;

describe('a native program\'s argument, as msys2-runtime 3.6.12 converts it', () => {
  // Observed: Git for Windows' bin\bash.exe running `node argv.js "$arg"`, which printed the argument node received.
  const observed: Record<string, string> = {
    '/': 'C:/Program Files/Git/',
    '/tmp': 'C:/Users/ASTEFA~1/AppData/Local/Temp',
    '/usr/bin': 'C:/Program Files/Git/usr/bin',
    '/etc/../usr': 'C:/Program Files/Git/etc/../usr',
    '/tmp/../..': 'C:/Users/ASTEFA~1/AppData/Local/Temp/../..',
    '/zz': 'C:/Program Files/Git/zz',
    '/zz/': 'C:/Program Files/Git/zz/',
    '/zz/./yy': 'C:/Program Files/Git/zz/yy',
    '/zz/..': 'C:/Program Files/Git/zz/..',
    '//zz': '/zz',
    '//zz/yy': '//zz/yy',
    '///zz': '//zz',
    '/c': 'C:/',
    '/c/zz': 'C:/zz',
    '/cygdrive/c/zz': 'C:/Program Files/Git/cygdrive/c/zz',
    '--opt=/zz': '--opt=C:/Program Files/Git/zz',
    '-I/zz': '-IC:/Program Files/Git/zz',
    '-L/zz': '-LC:/Program Files/Git/zz',
    '-Wl,-rpath,/zz': '-Wl,-rpath,C:/Program Files/Git/zz',
    '-DX=/zz': '-DX=C:/Program Files/Git/zz',
    'zz=/zz': 'zz=C:/Program Files/Git/zz',
    'x=y=/zz': 'x=y=C:/Program Files/Git/zz',
    '=/zz': '=C:/Program Files/Git/zz',
    '@/zz': '@C:/Program Files/Git/zz',
    '"/zz"': '"C:/Program Files/Git/zz"',
    'zz=/aa:/bb': 'zz=C:\\Program Files\\Git\\aa;C:\\Program Files\\Git\\bb',
    '--zz=/aa:/bb': '--zz=C:\\Program Files\\Git\\aa;C:\\Program Files\\Git\\bb',
    '/aa:/bb': 'C:\\Program Files\\Git\\aa;C:\\Program Files\\Git\\bb',
    '-o/zz,/yy': '-o/zz,C:/Program Files/Git/yy',
    '/aa,/bb': 'C:/Program Files/Git/aa,/bb',
    '/dev/null': 'nul',
    '/dev/stdin': '/proc/self/fd/0',
    // left as written
    '-aa:/bb': '-aa:/bb',
    '/aa:bb': '/aa:bb',
    '/aa;/bb': '/aa;/bb',
    './zz': './zz',
    '../zz': '../zz',
    'zz/yy': 'zz/yy',
    '/zz*': '/zz*',
    '/zz?': '/zz?',
    '/[zz]': '/[zz]',
    '~/zz': '~/zz',
    '/~zz': '/~zz',
    '/zz@@': '/zz@@',
    ':/zz': ':/zz',
    'aa::/zz': 'aa::/zz',
    'aa:./zz': 'aa:./zz',
    'aa:../zz': 'aa:../zz',
    'rr:/zz/yy': 'rr:/zz/yy',
    'http://zz/yy': 'http://zz/yy',
    'C:/zz': 'C:/zz',
    'C:\\zz': 'C:\\zz',
    'C:/zz;C:/yy': 'C:/zz;C:/yy',
    '\'/zz\'': '\'/zz\'',
    '`/zz': '`/zz',
    'a /zz': 'a /zz',
    ' /zz': ' /zz',
    '-/zz': '-/zz',
    '--/zz': '--/zz',
    // the skip before a path's start stops at a byte with the high bit set, as at a letter
    'Ж/.npmrc': 'Ж/.npmrc',
    'Иван/.npmrc': 'Иван/.npmrc',
    'é/x': 'é/x',
    '=Ж/x': '=Ж/x',
    'Ж=/zz': 'Ж=C:/Program Files/Git/zz',
    'aЖ:/zz': 'aЖ:/zz',
    // a converted argument's `;;` becomes `;`
    '/aa:/bb;;x': 'C:\\Program Files\\Git\\aa;\\bb;x',
    '/aa:/bb;;;x': 'C:\\Program Files\\Git\\aa;\\bb;x',
    'x=/aa::/bb': 'x=/aa::/bb',
  };

  it('matches every argument observed through the real runtime', () => {
    expect(Object.fromEntries(Object.keys(observed).map((arg) => [arg, converted(arg)]))).toEqual(observed);
  });

  it('gives each rooted path it placed, and no conversion where a rooted path lies below the runtime\'s virtual folders', () => {
    expect(msysArgument('--include=/zz:/yy', (posix) => namespace.argument(posix))?.paths).toEqual(['C:/Program Files/Git/zz', 'C:/Program Files/Git/yy']);
    // observed: `/proc/self` reaches the program as written, a path the check does not place
    expect(converted('/proc/self')).toBeUndefined();
    expect(converted('/proc/cygdrive/c/zz')).toBe('C:/zz');
  });
});

describe('MSYS2_ARG_CONV_EXCL, as msys2-runtime 3.6.12 matches each of its `;` entries', () => {
  // Observed: `MSYS2_ARG_CONV_EXCL=<value> node argv.js <arg>` through Git for Windows' bin\bash.exe.
  const observed: Array<[string, string, boolean]> = [
    ['*', '/zz', true],
    ['x;*', '/Users/zz/.npmrc', true],
    ['*;x', '/zz', true],
    ['q;/Us', '/Users/zz', true],
    ['q;/Us', '/zz', false],
    ['/nothing', '/zz', false],
    // an empty entry matches nothing
    [';/nothing', '/zz', false],
    ['', '/zz', false],
    [';', '/zz', false],
  ];

  it('keeps an argument an entry is `*` or begins, and converts any other', () => {
    expect(observed.map(([value, arg]) => [value, arg, argumentKept(arg, value)])).toEqual(observed);
  });
});
