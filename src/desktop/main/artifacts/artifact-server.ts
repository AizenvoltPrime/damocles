// Open in browser for an artifact (docs/artifacts.md "Export and import"): the loopback server of docs/invariants.md D73 to D77,
// run in main, serving only the standalone page of the artifact, built again by the chat's core at each request, without saved state.
import { PageHttpServer, type PageServeRead } from '../../../core/page-folders/http-server';

export const STANDALONE_PAGE = 'index.html';

/** An artifact as main serves it: the authority whose core holds it, and its id. */
export interface ArtifactServeTarget {
  readonly authority: string;
  readonly artifactId: string;
}

export interface ArtifactServerDeps {
  // the standalone page through a chat of this window holding a tab of the artifact; undefined when none does or core refused
  readonly page: (target: ArtifactServeTarget) => Promise<Uint8Array | undefined>;
  // ShellService.openExternal, which opens only canonical http and https
  readonly openExternal: (url: string) => Promise<boolean>;
}

export class ArtifactServer {
  private readonly server: PageHttpServer;
  private readonly openExternal: (url: string) => Promise<boolean>;

  constructor(deps: ArtifactServerDeps) {
    this.openExternal = deps.openExternal;
    this.server = new PageHttpServer(async ({ authority, pageId }, relPath): Promise<PageServeRead> => {
      if (relPath !== STANDALONE_PAGE) return { kind: 'missing' };
      const bytes = await deps.page({ authority, artifactId: pageId });
      // the header policy equals the page's meta policy, so its inlined data: scripts and sheets load, plus an opaque origin per page
      return bytes === undefined ? { kind: 'missing' } : { kind: 'file', bytes, policy: { scripts: 'standalone' } };
    });
  }

  /** A user's click: mints the artifact's token on its first open and opens its page in the user's browser. */
  async open(target: ArtifactServeTarget): Promise<boolean> {
    return this.openExternal(await this.server.urlOf({ authority: target.authority, pageId: target.artifactId }, STANDALONE_PAGE));
  }

  /** The artifact's URL stops working; called when the window's last tab of it closed. */
  revoke(target: ArtifactServeTarget): void {
    this.server.revoke({ authority: target.authority, pageId: target.artifactId });
  }

  /** The bound port while a token is live, for tests. */
  boundPort(): number | undefined {
    return this.server.boundPort();
  }

  dispose(): Promise<void> {
    return this.server.dispose();
  }
}
