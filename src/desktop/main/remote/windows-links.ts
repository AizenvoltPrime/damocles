// A remote core's asks for where the links below a folder on this computer's drives are (docs/link-index.md "Folders on a
// Windows drive"). Only a WSL distribution of this computer is answered, judged by the host record main connected it through.
import type { EndpointAsker } from '../../../shared/endpoint-relay';
import type { WindowsLinksAnswer, WindowsLinksFolder, WindowsLinksRequest } from '../../../shared/windows-links';

export const WINDOWS_LINKS_REFUSED = 'Only a WSL distribution of this computer may ask where the links on its drives are';

export interface WindowsLinksDeps {
  // the kind of the saved host the attach is to; undefined for an authority with no saved host (the loopback daemon)
  readonly hostKind: string | undefined;
  // the attach the ask arrived on; undefined for services built with no attach
  readonly asker: EndpointAsker | undefined;
  // this computer's core
  readonly sync: (asker: EndpointAsker, request: WindowsLinksRequest) => Promise<WindowsLinksAnswer>;
  readonly release: (asker: EndpointAsker, folder: WindowsLinksFolder) => Promise<void>;
}

/** The user.links calls of one attach, refused unless it is to a WSL distribution main reaches through wsl.exe on this computer. */
export function windowsLinksRelay({ hostKind, asker, sync, release }: WindowsLinksDeps): { windowsLinks(request: WindowsLinksRequest): Promise<WindowsLinksAnswer>; windowsLinksRelease(folder: WindowsLinksFolder): Promise<void> } {
  const allowed = hostKind === 'wsl' && asker !== undefined;
  return {
    windowsLinks: (request) => (allowed ? sync(asker, { drive: request.drive, folder: request.folder, ...(request.known !== undefined ? { known: request.known } : {}) }) : Promise.reject(new Error(WINDOWS_LINKS_REFUSED))),
    windowsLinksRelease: (folder) => (allowed ? release(asker, { drive: folder.drive, folder: folder.folder }) : Promise.reject(new Error(WINDOWS_LINKS_REFUSED))),
  };
}
