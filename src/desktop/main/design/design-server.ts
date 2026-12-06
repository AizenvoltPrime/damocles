// Open in browser on desktop (PD-10, PD-35): core's loopback server (D73 to D77), run in main and reading each file through the chat's
// own core, so local, SSH, WSL and container chats serve alike with no listener on the target. Only main's own UI opens it.
import { PageHttpServer, type PageServeRead } from '../../../core/page-folders/http-server';
import { designServePolicy } from '../../../core/page-folders/serve-policy';
import type { DesignPreviewFile } from '../../../shared/types/design';

/** A design as main serves it: the authority whose core holds it, and its id. */
export interface DesignServeTarget {
  readonly authority: string;
  readonly designId: string;
}

export interface DesignServerDeps {
  // design.read on the target's authority's own core
  readonly read: (target: DesignServeTarget, relPath: string) => Promise<DesignPreviewFile | 'tooLarge' | undefined>;
  // ShellService.openExternal, which opens only canonical http and https
  readonly openExternal: (url: string) => Promise<boolean>;
}

export class DesignServer {
  private readonly server: PageHttpServer;
  private readonly openExternal: (url: string) => Promise<boolean>;

  constructor(deps: DesignServerDeps) {
    this.openExternal = deps.openExternal;
    this.server = new PageHttpServer(async ({ authority, pageId }, relPath): Promise<PageServeRead> => {
      const file = await deps.read({ authority, designId: pageId }, relPath);
      if (file === undefined) return { kind: 'missing' };
      return file === 'tooLarge' ? { kind: 'tooLarge' } : { kind: 'file', bytes: file.bytes, policy: designServePolicy(file.fidelity) };
    });
  }

  /** A user's click: mints the design's token on its first open and opens relPath in the user's browser. */
  async open(target: DesignServeTarget, relPath: string): Promise<boolean> {
    return this.openExternal(await this.server.urlOf({ authority: target.authority, pageId: target.designId }, relPath));
  }

  /** The design's URLs stop working; called when its last tab and chat of this window closed. */
  revoke(target: DesignServeTarget): void {
    this.server.revoke({ authority: target.authority, pageId: target.designId });
  }

  /** The bound port while a token is live, for tests. */
  boundPort(): number | undefined {
    return this.server.boundPort();
  }

  dispose(): Promise<void> {
    return this.server.dispose();
  }
}
