import { describe, it, expect, vi } from "vitest";

vi.mock("../../../../logger", () => ({ log: vi.fn() }));

import { createHistoryHandlers } from "../history-handlers";
import type { HandlerDependencies, HandlerContext } from "../../types";

describe("requestRewindHistory", () => {
  it("bounds the history's wait by the session that asked, so a closed panel stops waiting for it", async () => {
    const extractRewindHistory = vi.fn(async () => ({ items: [], restorePoints: [] }));
    const deps = { postMessage: vi.fn(), historyManager: { extractRewindHistory } } as unknown as HandlerDependencies;
    const lifetime = new AbortController().signal;
    const session = { currentSessionId: "sess-1", checkpointsOff: undefined, checkpointFolder: () => "/ws", lifetime };
    const ctx = { host: {}, reply: {}, session, folder: { fsPath: "/ws" } } as unknown as HandlerContext;
    await createHistoryHandlers(deps).requestRewindHistory!({ type: "requestRewindHistory" } as never, ctx);
    expect(extractRewindHistory).toHaveBeenCalledWith("/ws", "sess-1", undefined, "/ws", lifetime);
  });
});
