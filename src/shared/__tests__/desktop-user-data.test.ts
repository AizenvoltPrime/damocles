import { describe, expect, it } from 'vitest';
import { DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME, electronUserData } from '../desktop-user-data';

describe("Electron's default userData folder", () => {
  it('is the appData folder Electron gave main joined with the name, whatever the environment says', () => {
    const env = { APPDATA: 'D:\\elsewhere', XDG_CONFIG_HOME: '/srv/elsewhere' };
    expect(electronUserData(DESKTOP_DEV_APP_NAME, { platform: 'win32', env, home: 'C:\\Users\\ada', appData: 'C:\\Users\\ada\\AppData\\Roaming' })).toBe('C:\\Users\\ada\\AppData\\Roaming\\damocles-dev');
    expect(electronUserData(DESKTOP_APP_NAME, { platform: 'linux', env, home: '/home/ada', appData: '/home/ada/.config' })).toBe('/home/ada/.config/damocles');
  });

  it('is the roaming AppData folder joined with the name on Windows, its default location when APPDATA is unset', () => {
    const place = { platform: 'win32', home: 'C:\\Users\\ada' } as const;
    expect(electronUserData(DESKTOP_APP_NAME, { ...place, env: { APPDATA: 'D:\\Profiles\\ada\\Roaming' } })).toBe('D:\\Profiles\\ada\\Roaming\\damocles');
    expect(electronUserData(DESKTOP_DEV_APP_NAME, { ...place, env: {} })).toBe('C:\\Users\\ada\\AppData\\Roaming\\damocles-dev');
    expect(electronUserData(DESKTOP_APP_NAME, { ...place, env: { APPDATA: '' } })).toBe('C:\\Users\\ada\\AppData\\Roaming\\damocles');
  });

  it('is under Application Support on macOS, whatever XDG_CONFIG_HOME says', () => {
    expect(electronUserData(DESKTOP_APP_NAME, { platform: 'darwin', env: { XDG_CONFIG_HOME: '/srv/config' }, home: '/Users/ada' })).toBe('/Users/ada/Library/Application Support/damocles');
  });

  it('is under an absolute XDG_CONFIG_HOME on Linux, else under ~/.config, since the XDG spec ignores a relative one', () => {
    const place = { platform: 'linux', home: '/home/ada' } as const;
    expect(electronUserData(DESKTOP_APP_NAME, { ...place, env: { XDG_CONFIG_HOME: '/srv/config/' } })).toBe('/srv/config/damocles');
    expect(electronUserData(DESKTOP_DEV_APP_NAME, { ...place, env: { XDG_CONFIG_HOME: 'config' } })).toBe('/home/ada/.config/damocles-dev');
    expect(electronUserData(DESKTOP_APP_NAME, { ...place, env: { XDG_CONFIG_HOME: '' } })).toBe('/home/ada/.config/damocles');
    expect(electronUserData(DESKTOP_APP_NAME, { ...place, env: {} })).toBe('/home/ada/.config/damocles');
  });
});
