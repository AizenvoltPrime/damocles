import { describe, it, expect, beforeEach, vi } from "vitest";

/** Captured so a rejection can be proved never to log the config it rejected. */
const logMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../logger", () => ({ log: logMock }));
vi.mock("../../../settings-manager/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../settings-manager/utils")>()),
  updateConfigAtEffectiveScope: vi.fn(async (_platform: unknown, key: string) => ({ key, home: "user" as const })),
}));

import { createSettingsHandlers } from "../settings-handlers";
import { McpWriteError } from "../../../settings-manager/managers/mcp-config-write";
import type { HandlerDependencies, HandlerContext } from "../../types";
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from "../../../../../shared/types/messages";
import type { McpScope } from "../../../../session-types";
import { createFakePlatform } from "../../../../../__mocks__/fake-platform";
import { specOf } from "../../../../pi-session/mcp/__tests__/fake-server-manager";

/**
 * The three `~/.damocles/mcp.json` handlers. What matters here is the *wiring* the brief specifies —
 * that a successful write reloads the merged config and re-feeds the live session (so the change lands
 * with no window reload), that every attempt is acknowledged (the form holds the user's typed
 * definition until it is), and that a rejected write touches none of that while still re-pushing status
 * so the panel can never be left showing a state that never happened. The write itself and the rules it
 * enforces are covered in `settings-manager/managers/__tests__/mcp-config-write.test.ts`.
 */
function setup(failure?: Error) {
  const calls: string[] = [];
  const posted: ExtensionToWebviewMessage[] = [];
  const fedServers: McpScope[] = [];

  const mutation = vi.fn(async () => {
    calls.push("write");
    if (failure) throw failure;
  });

  const settingsManager = {
    addMcpServer: mutation,
    updateMcpServer: mutation,
    deleteMcpServer: mutation,
    setServerEnabled: vi.fn(async () => {}),
    loadMcpConfig: vi.fn(async () => { calls.push("loadMcpConfig"); }),
    getEnabledMcpServers: vi.fn((folderKey: string): McpScope => ({
      userUnion: { docs: specOf({ command: "docs-server" }) },
      userVisible: ["docs"],
      folder: { [`${folderKey}-only`]: specOf({ command: folderKey }, { folderScoped: true }) },
    })),
    buildMcpConfigUpdate: vi.fn((folderKey: string) => {
      calls.push("buildMcpConfigUpdate");
      return { type: "mcpConfigUpdate", servers: [{ name: `${folderKey}-only`, status: "idle", enabled: true }], configErrors: [] } as const;
    }),
    sendMcpStatus: vi.fn(async () => { calls.push("sendMcpStatus"); }),
  };

  const host = {};
  const folder = { key: "a" };
  const session = {
    setMcpServers: (scope: McpScope) => { calls.push("setMcpServers"); fedServers.push(scope); },
  };
  const deps = {
    postMessage: (_host: unknown, msg: ExtensionToWebviewMessage) => { posted.push(msg); },
    settingsManager,
    // One open panel, so the config refresh can be observed as a broadcast rather than a targeted post.
    getPanels: () => new Map([["panel-1", { host, session, folder }]]),
  } as unknown as HandlerDependencies;

  const ctx = { host, session, folder } as unknown as HandlerContext;

  const handlers = createSettingsHandlers(deps);
  const run = (msg: WebviewToExtensionMessage) => handlers[msg.type]!(msg, ctx);
  return { run, calls, posted, fedServers, settingsManager, mutation };
}

const STDIO = { command: "docs-server" } as const;
const REQ = "req-1";

const acks = (posted: ExtensionToWebviewMessage[]) =>
  posted.filter((m): m is Extract<ExtensionToWebviewMessage, { type: "mcpWriteResult" }> => m.type === "mcpWriteResult");

beforeEach(() => logMock.mockClear());

describe("mcpAddServer / mcpUpdateServer / mcpDeleteServer — success", () => {
  it("writes, reloads the merged config, re-feeds the live session, refreshes panels, then acknowledges", async () => {
    const { run, calls, posted, fedServers } = setup();

    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(calls).toEqual([
      "write", "loadMcpConfig", "setMcpServers", "buildMcpConfigUpdate", "sendMcpStatus",
    ]);
    expect(fedServers[0]).toEqual({ userUnion: { docs: specOf({ command: "docs-server" }) }, userVisible: ["docs"], folder: { "a-only": specOf({ command: "a" }, { folderScoped: true }) } });
    expect(acks(posted)).toEqual([{ type: "mcpWriteResult", requestId: REQ, ok: true }]);
  });

  it("broadcasts the refreshed config rather than posting it only to the acting panel", async () => {
    const { run, posted } = setup();

    // The watcher cannot be relied on to reach the other panels: it watches the *directory* of the
    // user-global files, and a non-recursive watcher over a directory that did not exist when it was
    // created never fires. A second panel would then act on a list missing this write.
    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(posted.filter(m => m.type === "mcpConfigUpdate")).toHaveLength(1);
  });

  it("feeds and refreshes every panel with its own folder's scope and list, never the acting panel's", async () => {
    // A user-scope write changes every folder's scope, and each folder has its own MCP client.
    const { settingsManager } = setup();
    const otherPosted: ExtensionToWebviewMessage[] = [];
    const otherFed: unknown[] = [];
    const otherHost = {};
    const panels = new Map<string, unknown>([
      ["panel-1", { host: {}, session: { setMcpServers: () => {} }, folder: { key: "a" } }],
      ["panel-2", { host: otherHost, session: { setMcpServers: (scope: unknown) => { otherFed.push(scope); } }, folder: { key: "b" } }],
    ]);
    const handlers = createSettingsHandlers({
      postMessage: (target: unknown, msg: ExtensionToWebviewMessage) => { if (target === otherHost) otherPosted.push(msg); },
      settingsManager,
      getPanels: () => panels,
    } as unknown as HandlerDependencies);

    await handlers.mcpReloadConfig!({ type: "mcpReloadConfig" }, { host: {}, session: { setMcpServers: () => {} }, folder: { key: "a" } } as unknown as HandlerContext);

    expect(otherFed).toEqual([{ userUnion: { docs: specOf({ command: "docs-server" }) }, userVisible: ["docs"], folder: { "b-only": specOf({ command: "b" }, { folderScoped: true }) } }]);
    const update = otherPosted.find((m): m is Extract<ExtensionToWebviewMessage, { type: "mcpConfigUpdate" }> => m.type === "mcpConfigUpdate");
    expect(update?.servers.map(server => server.name)).toEqual(["b-only"]);
  });

  it.each([
    ["toggleMcpServer", { type: "toggleMcpServer", serverName: "docs", enabled: false }],
    ["setMcpEnabled", { type: "setMcpEnabled", enabled: false }],
  ] as const)("%s feeds every panel the scope of that panel's own folder", async (_label, msg) => {
    const { settingsManager } = setup();
    const fed = new Map<string, McpScope[]>([["a", []], ["b", []]]);
    const panel = (key: string) => ({
      host: {},
      session: { setMcpServers: (scope: McpScope) => { fed.get(key)!.push(scope); } },
      folder: { key },
    });
    const panels = new Map<string, unknown>([["panel-1", panel("a")], ["panel-2", panel("b")]]);
    const handlers = createSettingsHandlers({
      postMessage: () => {},
      settingsManager,
      getPanels: () => panels,
      // updateConfigAtEffectiveScope is mocked, so the store holds the value the write would have left
      platform: createFakePlatform({ settings: { user: { "damocles.mcp.enabled": false } } }),
    } as unknown as HandlerDependencies);

    await handlers[msg.type]!(msg, panels.get("panel-1") as HandlerContext);

    expect(settingsManager.getEnabledMcpServers.mock.calls.map(([key]) => key).sort()).toEqual(["a", "b"]);
    expect(fed.get("a")).toEqual([settingsManager.getEnabledMcpServers("a")]);
    expect(fed.get("b")).toEqual([settingsManager.getEnabledMcpServers("b")]);
  });

  it("checks a new name against the acting panel's folder", async () => {
    const { run, settingsManager } = setup();

    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(settingsManager.addMcpServer).toHaveBeenCalledWith("a", "docs", STDIO);
  });

  it("passes the pre-rename name and the new name through to the update", async () => {
    const { run, settingsManager } = setup();

    await run({ type: "mcpUpdateServer", requestId: REQ, serverName: "docs", newServerName: "handbook", config: STDIO, fields: ["command"] });

    expect(settingsManager.updateMcpServer).toHaveBeenCalledWith("a", "docs", "handbook", STDIO, ["command"]);
  });

  it("passes undefined as the new name for an in-place edit, and no field list from a form that sent none", async () => {
    const { run, settingsManager } = setup();

    await run({ type: "mcpUpdateServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(settingsManager.updateMcpServer).toHaveBeenCalledWith("a", "docs", undefined, STDIO, undefined);
  });

  it("applies the same reload-and-refeed sequence on delete", async () => {
    const { run, calls, settingsManager } = setup();

    await run({ type: "mcpDeleteServer", requestId: REQ, serverName: "docs" });

    expect(settingsManager.deleteMcpServer).toHaveBeenCalledWith("docs");
    expect(calls).toEqual([
      "write", "loadMcpConfig", "setMcpServers", "buildMcpConfigUpdate", "sendMcpStatus",
    ]);
  });
});

describe("mcpAddServer / mcpUpdateServer / mcpDeleteServer — rejection", () => {
  it("acknowledges the failure with a translatable code and does not reload or re-feed anything", async () => {
    const { run, calls, posted } = setup(
      new McpWriteError("nameExists", '"docs" already exists in ~/.damocles/mcp.json', { name: "docs" }),
    );

    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(calls).toEqual(["write", "sendMcpStatus"]);
    expect(acks(posted)).toEqual([
      { type: "mcpWriteResult", requestId: REQ, ok: false, error: { code: "nameExists", params: { name: "docs" } } },
    ]);
    // No notification: the panel renders the reason inline against the still-open form, and a toast
    // as well would say the same thing twice.
    expect(posted.filter(m => m.type === "notification")).toHaveLength(0);
  });

  it("reports an unexpected failure as writeFailed rather than dropping the acknowledgement", async () => {
    // A missing ack strands the dialog open forever, so every path must produce exactly one.
    const { run, posted } = setup(new Error("EACCES: permission denied"));

    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(acks(posted)).toHaveLength(1);
    expect(acks(posted)[0]).toMatchObject({ ok: false, error: { code: "writeFailed" } });
  });

  it.each([
    ["mcpAddServer", { type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO }],
    ["mcpUpdateServer", { type: "mcpUpdateServer", requestId: REQ, serverName: "docs", config: STDIO }],
    ["mcpDeleteServer", { type: "mcpDeleteServer", requestId: REQ, serverName: "docs" }],
  ] as const)("re-pushes status after a failed %s so the panel cannot show an optimistic state", async (_l, msg) => {
    const { run, calls, posted } = setup(new Error("boom"));

    await run(msg as WebviewToExtensionMessage);

    expect(calls.at(-1)).toBe("sendMcpStatus");
    expect(acks(posted)).toHaveLength(1);
    expect(acks(posted)[0]?.ok).toBe(false);
  });

  it("logs the server name and the reason, never the config it rejected", async () => {
    const { run } = setup(new Error("rejected"));

    await run({
      type: "mcpAddServer",
      requestId: REQ,
      serverName: "docs",
      config: { command: "docs-server", env: { API_KEY: "sk-live-SECRET" } },
    });

    const logged = JSON.stringify(logMock.mock.calls);
    expect(logged).toContain("docs");
    expect(logged).not.toContain("sk-live-SECRET");
    expect(logged).not.toContain("API_KEY");
  });

  it("still refreshes the panel when the post-write reload throws, and still fails the ack", async () => {
    const { run, posted, settingsManager } = setup();
    settingsManager.loadMcpConfig.mockRejectedValueOnce(new Error("mcp.json is unreadable"));

    await run({ type: "mcpAddServer", requestId: REQ, serverName: "docs", config: STDIO });

    expect(posted.filter(m => m.type === "mcpConfigUpdate")).toHaveLength(1);
    expect(acks(posted)).toHaveLength(1);
    expect(acks(posted)[0]?.ok).toBe(false);
  });

  it("never puts the rejected config in the acknowledgement either", async () => {
    const { run, posted } = setup(new Error("rejected"));

    await run({
      type: "mcpAddServer",
      requestId: REQ,
      serverName: "docs",
      config: { command: "docs-server", env: { API_KEY: "sk-live-SECRET" } },
    });

    expect(JSON.stringify(acks(posted))).not.toContain("sk-live-SECRET");
  });
});

describe("mcpReloadConfig", () => {
  it("refreshes the panel even when the reload throws, so the Reload button is not left in flight", async () => {
    // The button's in-flight state ends on `mcpConfigUpdate`; without one it spins until its
    // lost-ack timeout, over a panel showing state that no longer matches the host.
    const { run, posted, settingsManager } = setup();
    settingsManager.loadMcpConfig.mockRejectedValueOnce(new Error("mcp.json is unreadable"));

    await expect(run({ type: "mcpReloadConfig" })).rejects.toThrow("mcp.json is unreadable");

    expect(posted.filter(m => m.type === "mcpConfigUpdate")).toHaveLength(1);
    expect(settingsManager.sendMcpStatus).toHaveBeenCalled();
  });
});
