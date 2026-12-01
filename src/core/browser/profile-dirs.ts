import { homedir } from 'os';
import { join } from 'path';

/** The browser profile of this computer's chats: cookies and sign-ins of every page they opened. */
export function localProfileDir(): string {
  return join(homedir(), '.damocles', 'browser-profile');
}

/** The folder of every remote authority's own profile. */
export function remoteProfilesDir(): string {
  return join(homedir(), '.damocles', 'browser-profiles');
}

/** A remote authority's own profile, so its pages share no cookies or logins with local chats or other hosts. */
export function remoteProfileDir(authority: string): string {
  return join(remoteProfilesDir(), authority);
}
