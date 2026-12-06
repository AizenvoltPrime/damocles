import { describe, expect, it } from 'vitest';
import { hostsFolder } from '../hosts-folder';

const ENV = { SystemRoot: 'C:\\Windows' };

describe('the folder Windows reads its hosts file from (Tcpip\\Parameters\\DataBasePath)', () => {
  it('is %SystemRoot%\\System32\\drivers\\etc only when the value is absent', () => {
    expect(hostsFolder({ kind: 'absent' }, ENV)).toEqual({ folder: 'C:\\Windows\\System32\\drivers\\etc' });
  });

  // a letter this logon session maps or substitutes is not the one Windows' DNS client service sees, so the caller checks the drive
  it('is the value as read when it is a local absolute path, with the drive it lies on', () => {
    expect(hostsFolder({ kind: 'text', folder: 'D:\\net\\etc' }, ENV)).toEqual({ folder: 'D:\\net\\etc', drive: 'D:\\' });
    expect(hostsFolder({ kind: 'text', folder: 'c:\\Windows\\System32\\drivers\\etc\\' }, ENV)).toEqual({ folder: 'c:\\Windows\\System32\\drivers\\etc\\', drive: 'c:\\' });
  });

  it.each([
    ['empty', ''],
    ['relative', 'drivers\\etc'],
    ['drive-relative', 'C:drivers\\etc'],
    ['root-relative', '\\Windows\\System32\\drivers\\etc'],
    ['a UNC share', '\\\\server\\share\\etc'],
    ['a device path', '\\\\?\\C:\\Windows\\System32\\drivers\\etc'],
    ['a local device namespace path', '\\\\.\\C:\\etc'],
    ['a device name', 'C:\\etc\\NUL'],
    ['still unexpanded', '%SystemRoot%\\System32\\drivers\\etc'],
    ['an alternate data stream', 'C:\\etc:stream'],
  ])('names no folder, so no hosts name counts as this computer, when the value is %s', (_name, folder) => {
    expect(hostsFolder({ kind: 'text', folder }, ENV)).toBeUndefined();
  });

  it('names no folder for a value of another registry type or longer than any path', () => {
    expect(hostsFolder({ kind: 'unusable' }, ENV)).toBeUndefined();
  });
});
