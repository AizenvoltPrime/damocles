// When a remote chat page's sends wait in main, and how its held messages reach its core: docs/invariants.md "Desktop host",
// held messages.
import { HeldFlushes, type OfflineQueue, type QueuedSend, type ShownChat } from './offline-queue';

// The daemon's core answers chats.sessionFileExists; without it no held message goes to a conversation other than its own.
export const SESSION_FILE_EXISTS_FEATURE = 'chats.sessionFileExists';

/** A chat page as held delivery reads it (DesktopPanel). */
export interface HeldPage {
  readonly panelId: string;
  readonly authority: string;
  readonly panelToken: string | undefined;
  // the token whose held messages the page shows: its own, or a mirrored transcript's saved chat's
  readonly heldToken: string | undefined;
  // set on a mirrored transcript, which has no composer
  readonly offline: object | undefined;
  readonly isDisposed: boolean;
  // posts the message to core as the page itself would
  deliver(message: QueuedSend): void;
}

export interface HeldDeliveryDeps<V extends HeldPage> {
  readonly queue: () => OfflineQueue | undefined;
  // the features of the authority's usable connection; undefined while it has none
  readonly connection: (authority: string) => { readonly features: readonly string[] } | undefined;
  // the chat's turn runs, so a flushed message queues behind it
  readonly busy: (view: V) => boolean;
  // settles once the chat is set up on its core: its restore, then core's own set-up
  readonly setUp: (view: V) => Promise<void>;
  readonly sessionFileExists: (view: V, sessionId: string) => Promise<boolean>;
  // runs elapsed after ms unless the returned cancel ran first
  readonly wait: (ms: number, elapsed: () => void) => () => void;
  readonly report: (err: unknown) => void;
}

const NONE: ReadonlySet<string> = new Set();

/** Each remote chat page's held messages: whether its sends wait in main, and their flush to its core. */
export class HeldDelivery<V extends HeldPage> {
  readonly flushes: HeldFlushes<V>;
  private readonly deps: HeldDeliveryDeps<V>;

  constructor(deps: HeldDeliveryDeps<V>) {
    this.deps = deps;
    this.flushes = new HeldFlushes<V>({
      awaitsConversation: (view) => view.panelToken !== undefined && deps.queue()?.awaitsConversation(view.panelToken) === true,
      redirectable: (view, shown) => (view.panelToken === undefined ? [] : deps.queue()?.redirectable(view.panelToken, shown) ?? []),
      storedNothing: (view, sessionIds) => this.storedNothing(view, sessionIds),
      flush: (view, shown, storedNothing) => this.hand(view, shown, storedNothing),
      wait: deps.wait,
      report: deps.report,
    });
  }

  /** Whether a live remote chat page's send waits in main: its host is away, or its held messages have not all gone yet. */
  holds(view: V): boolean {
    const token = view.heldToken;
    const queue = this.deps.queue();
    if (!queue || view.authority === 'local' || view.offline || token === undefined) return false;
    return this.deps.connection(view.authority) === undefined || this.flushes.holdsSends(view) || queue.waits(token);
  }

  /** The page's held messages flush once its chat is set up on its core; its own sends wait behind them meanwhile. */
  flush(view: V): void {
    const ticket = this.flushes.begin(view);
    this.deps.setUp(view)
      .then(() => {
        if (view.isDisposed || !this.deps.connection(view.authority)) this.flushes.abandon(view, ticket);
        else this.flushes.setUp(view, ticket);
      })
      .catch((err: unknown) => {
        this.flushes.abandon(view, ticket);
        this.deps.report(err);
      });
  }

  // a host from before chats.sessionFileExists confirms nothing, so no held message goes elsewhere than it was typed for
  private async storedNothing(view: V, sessionIds: readonly string[]): Promise<ReadonlySet<string>> {
    if (this.deps.connection(view.authority)?.features.includes(SESSION_FILE_EXISTS_FEATURE) !== true) return NONE;
    const empty = await Promise.all(sessionIds.map(async (sessionId) => ((await this.deps.sessionFileExists(view, sessionId)) ? [] : [sessionId])));
    return new Set(empty.flat());
  }

  private hand(view: V, shown: ShownChat | undefined, storedNothing: ReadonlySet<string>): void {
    const token = view.panelToken;
    const queue = this.deps.queue();
    if (!queue || token === undefined || view.isDisposed || view.offline || !this.deps.connection(view.authority)) return;
    queue.flush(token, this.deps.busy(view), (message) => view.deliver(message), shown, storedNothing);
  }
}
