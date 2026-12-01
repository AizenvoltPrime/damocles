import { describe, it, expect, beforeEach, vi } from "vitest";

// Shared ordered event log + recorded writes, populated by the fs mock and the session mock so the test
// can assert the continuation plan file is written right after the swap and BEFORE the turn runs.
const H = vi.hoisted(() => ({ events: [] as string[], writes: [] as { path: string; content: string }[] }));

vi.mock("fs/promises", () => ({
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async (p: unknown, content: unknown) => {
    H.events.push(`write:${String(p)}`);
    H.writes.push({ path: String(p), content: String(content) });
  }),
}));

vi.mock("../../../session-file-path", () => ({ resolveSessionFilePath: vi.fn(async () => null) }));

const syncRules = vi.hoisted(() => vi.fn(async (): Promise<LocalizedText[]> => []));
vi.mock("../../../settings-manager/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../settings-manager/utils")>()),
  syncPermissionRulesToSettings: syncRules,
}));

import { createPermissionHandlers } from "../permission-handlers";
import { ApprovalManager } from "../../../../permission-handler/managers/approval-manager";
import { PermissionState } from "../../../../permission-handler/state";
import { PermissionHandler } from "../../../../permission-handler";
import type { DiffManager } from "../../../../permission-handler/diff-manager";
import type { PermissionUpdate } from "../../../../../shared/types/permissions";
import type { LocalizedText } from "../../../../../shared/localized-text";
import type { ExtensionToWebviewMessage } from "../../../../../shared/types/messages";
import { l } from "../../../../l10n";
import { MAX_PROMPT_ANSWER_CHARS } from "../../../../../shared/types/constants";
import { buildPlanImplementationMessage } from "../../utils";
import { computePlanFilePath } from "../../../../paths";
import type { HandlerContext, HandlerDependencies } from "../../types";
import { createFakePlatform } from "../../../../../__mocks__/fake-platform";
import { getPiCodingAgent } from "../../../../pi-session/pi-loader";

function setup() {
  H.events.length = 0;
  H.writes.length = 0;
  let sessionId = "old-1aaaaaaa";
  const session = {
    getPlanFilePath: vi.fn(() => "/old-plan.md"),
    getPlanContent: vi.fn<() => Promise<string | null>>(async () => "# Plan: do X"),
    persistenceSessionId: "old-1aaaaaaa",
    get currentSessionId() {
      return sessionId;
    },
    clear: vi.fn(() => {
      H.events.push("clear");
    }),
    whenReplaced: vi.fn(async () => {
      H.events.push("swap");
      sessionId = "new-2bbbbbbb";
    }),
    sendMessage: vi.fn(async () => {
      H.events.push("send-start");
      await new Promise((r) => setTimeout(r, 5));
      H.events.push("send-resolve");
    }),
  };
  const permissionHandler = { resolvePlanApproval: vi.fn() };
  const settingsManager = {
    handleSetPermissionMode: vi.fn(async () => undefined),
    sendCurrentSettings: vi.fn(async () => undefined),
    sendModelForPanel: vi.fn(),
  };
  const platform = createFakePlatform();
  const deps = {
    postMessage: vi.fn((_host: unknown, message: { type: string }) => {
      H.events.push(`post:${message.type}`);
    }),
    settingsManager,
    platform,
  } as unknown as HandlerDependencies;
  const ctx = { folder: { key: "/ws", fsPath: "/ws", name: "ws", label: "ws", projectScope: true }, host: {}, session, permissionHandler, panelId: "p1" } as unknown as HandlerContext;
  return { session, permissionHandler, settingsManager, deps, ctx, platform };
}

describe("approvePlan — clear context", () => {
  beforeEach(() => {
    H.events.length = 0;
    H.writes.length = 0;
  });

  it("writes the continuation plan file right after the swap, before the implementation turn runs", async () => {
    const { deps, ctx } = setup();
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never,
      ctx,
    );

    // The full plan handed to the continuation comes from the on-disk file (getPlanContent), not a
    // webview-echoed summary.
    const newMessage = buildPlanImplementationMessage("# Plan: do X", null);
    const continuationPath = computePlanFilePath("new-2bbbbbbb", newMessage);

    // The continuation plan was written, to the SAME path resolvePlanFilePath would compute (id + first
    // message = the implementation prompt), with the on-disk plan content.
    const written = H.writes.find((w) => w.path === continuationPath);
    expect(written?.content).toBe("# Plan: do X");

    // Crux: the continuation write happens after the swap and BEFORE the turn even starts — so "view
    // session plan" works the moment the new session is created, not only after streaming ends.
    const writeIdx = H.events.indexOf(`write:${continuationPath}`);
    const swapIdx = H.events.indexOf("swap");
    const sendStartIdx = H.events.indexOf("send-start");
    expect(swapIdx).toBeGreaterThanOrEqual(0);
    expect(writeIdx).toBeGreaterThan(swapIdx);
    expect(writeIdx).toBeLessThan(sendStartIdx);
  });

  it("clears the session before the webview drops the conversation, so the queue the clear returns reaches the composer", async () => {
    const { deps, ctx } = setup();
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never,
      ctx,
    );

    // A queueCancelled that lands after sessionCleared finds no chip or echo left to return.
    expect(H.events.indexOf("clear")).toBeGreaterThanOrEqual(0);
    expect(H.events.indexOf("clear")).toBeLessThan(H.events.indexOf("post:sessionCleared"));
  });

  it("sources the continuation plan from getPlanContent (the on-disk file), not the webview", async () => {
    const { session, deps, ctx } = setup();
    session.getPlanContent.mockResolvedValueOnce("# Plan: from disk");
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never,
      ctx,
    );

    const newMessage = buildPlanImplementationMessage("# Plan: from disk", null);
    const continuationPath = computePlanFilePath("new-2bbbbbbb", newMessage);
    const written = H.writes.find((w) => w.path === continuationPath);
    expect(written?.content).toBe("# Plan: from disk");
  });

  it("does NOT write/overwrite the planning session's own plan file", async () => {
    const { deps, ctx } = setup();
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never,
      ctx,
    );
    expect(H.events).not.toContain("write:/old-plan.md");
    expect(H.writes.some((w) => w.path === "/old-plan.md")).toBe(false);
  });

  describe("refused as busy, because a send, a turn or a compaction took the new session first", () => {
    function refused(turnRunning: boolean) {
      const h = setup();
      const toPanel: ExtensionToWebviewMessage[] = [];
      const toApprover: ExtensionToWebviewMessage[] = [];
      const host = { id: "panel" };
      const reply = { id: "approving view" };
      Object.assign(h.session, { turnRunning, sendMessage: vi.fn(async () => "busy" as const) });
      Object.assign(h.deps, { postMessage: (target: unknown, message: ExtensionToWebviewMessage) => (target === reply ? toApprover : toPanel).push(message) });
      Object.assign(h.ctx, { host, reply });
      return { ...h, toPanel, toApprover };
    }
    /** A view's spinner: raised by the clear's pending message, then set by each `processing` core posts it. */
    const spinnerAfter = (posted: readonly ExtensionToWebviewMessage[]): boolean =>
      posted.reduce((shown, m) => (m.type === "sessionCleared" && m.pendingMessage ? true : m.type === "processing" ? m.isProcessing : shown), false);

    it.each([true, false])("lowers every view's spinner unless a turn runs (a turn running: %s)", async (turnRunning) => {
      const h = refused(turnRunning);
      await createPermissionHandlers(h.deps).approvePlan!({ type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never, h.ctx);
      expect(spinnerAfter(h.toPanel)).toBe(turnRunning);
    });

    it("tells the approving view the plan was not sent, with no feedback typed", async () => {
      const h = refused(false);
      await createPermissionHandlers(h.deps).approvePlan!({ type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never, h.ctx);
      expect(h.toPanel.filter((m) => m.type === "promptReturned")).toEqual([{ type: "promptReturned", content: [], reason: "sendInProgress", correlationId: expect.stringMatching(/^plan-impl-/) }]);
      expect(h.toApprover).toEqual([{ type: "notification", message: l("The approved plan was not sent, because this chat started working on something else first."), notificationType: "warning" }]);
    });

    it("gives the typed feedback back to the approving view with the same notice", async () => {
      const h = refused(false);
      await createPermissionHandlers(h.deps).approvePlan!({ type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true, feedback: " keep the tests " } as never, h.ctx);
      expect(h.toApprover).toEqual([{
        type: "promptReturned",
        content: [{ type: "text", text: "keep the tests" }],
        reason: "sendInProgress",
        detail: l("The approved plan was not sent, because this chat started working on something else first."),
      }]);
    });
  });

  it("skips the swap and persists nothing when the plan file is gone (defensive)", async () => {
    const { session, permissionHandler, deps, ctx, platform } = setup();
    session.getPlanContent.mockResolvedValueOnce(null);
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, clearContext: true } as never,
      ctx,
    );
    expect(H.writes).toHaveLength(0);
    expect(H.events).not.toContain("clear");
    expect(session.sendMessage).not.toHaveBeenCalled();
    expect(permissionHandler.resolvePlanApproval).toHaveBeenCalledWith("t1", false, expect.anything());
    expect(platform.notifications.calls.map((c) => c.level)).toEqual(["info"]);
  });
});

describe("approvePlan — normal approve (no clear context)", () => {
  beforeEach(() => {
    H.events.length = 0;
    H.writes.length = 0;
  });

  it("writes NO plan file — the model's own plan file is already authoritative", async () => {
    const { session, permissionHandler, deps, ctx } = setup();
    const handlers = createPermissionHandlers(deps);
    await handlers.approvePlan!(
      { type: "approvePlan", toolUseId: "t1", approved: true, approvalMode: "acceptEdits" } as never,
      ctx,
    );
    // No overwrite of the planning session's plan file (the old "guaranteed write" was removed); and the
    // handler must not even read the plan on this path.
    expect(H.writes).toHaveLength(0);
    expect(session.getPlanContent).not.toHaveBeenCalled();
    expect(session.getPlanFilePath).not.toHaveBeenCalled();
    expect(permissionHandler.resolvePlanApproval).toHaveBeenCalledWith("t1", true, expect.anything());
  });
});

describe("approveEdit — saving an always-allow rule", () => {
  const RULE: PermissionUpdate[] = [{
    type: "addRules",
    rules: [{ toolName: "Bash", ruleContent: "git:*" }],
    behavior: "allow",
    destination: "localSettings",
  }];

  function approvalSetup() {
    syncRules.mockClear();
    const state = new PermissionState();
    const diffManager = { closeDiffView: async () => undefined } as unknown as DiffManager;
    const manager = new ApprovalManager(state, diffManager, () => vi.fn());
    const { deps, ctx, platform } = setup();
    const permissionHandler = {
      resolveApproval: manager.resolveApproval.bind(manager),
      savingPermissionRules: vi.fn(),
    };
    const approveEdit = createPermissionHandlers(deps).approveEdit!;
    const answer = (toolUseId: string) => approveEdit(
      { type: "approveEdit", toolUseId, approved: true, updatedPermissions: RULE } as never,
      { ...ctx, permissionHandler } as unknown as HandlerContext,
    );
    return { state, manager, answer, platform, permissionHandler };
  }

  const shellCall = (toolUseID: string) => ({ signal: new AbortController().signal, toolUseID, parentToolUseId: null });

  it("saves to the folder the prompt was raised in, not the one the panel shows when the click lands", async () => {
    const { state, manager, answer, permissionHandler } = approvalSetup();
    state.workspacePath = "/folder-a";
    const toolCall = manager.handleShellPermission("Bash", { command: "git status" }, shellCall("t1"));
    state.workspacePath = "/folder-b";

    await answer("t1");

    expect((await toolCall).behavior).toBe("allow");
    expect(syncRules).toHaveBeenCalledWith(RULE, "/folder-a");
    // the chat's next call waits for this write, not the evaluator's cached files
    expect(permissionHandler.savingPermissionRules).toHaveBeenCalledExactlyOnceWith(syncRules.mock.results[0]!.value);
  });

  it("hands the evaluator the write before it lands, since the approved call already runs", async () => {
    const { state, manager, answer, permissionHandler } = approvalSetup();
    let land!: (failures: LocalizedText[]) => void;
    syncRules.mockReturnValueOnce(new Promise((resolve) => (land = resolve)));
    state.workspacePath = "/folder-a";
    const toolCall = manager.handleShellPermission("Bash", { command: "git status" }, shellCall("t1"));

    const answered = answer("t1");
    expect((await toolCall).behavior).toBe("allow");
    await vi.waitFor(() => expect(permissionHandler.savingPermissionRules).toHaveBeenCalledOnce());
    land([]);
    await answered;
  });

  it("tells the user about each rule that was not saved", async () => {
    const { state, manager, answer, platform } = approvalSetup();
    syncRules.mockResolvedValueOnce([{ message: "Could not save {0}: {1}", args: ["a.json", "EACCES"] }, { message: "Could not save {0}: {1}", args: ["b.json", "EACCES"] }]);
    state.workspacePath = "/folder-a";
    const toolCall = manager.handleShellPermission("Bash", { command: "git status" }, shellCall("t1"));

    await answer("t1");

    expect((await toolCall).behavior).toBe("allow");
    expect(platform.notifications.calls).toEqual([
      { level: "warn", message: "Could not save a.json: EACCES", text: { message: "Could not save {0}: {1}", args: ["a.json", "EACCES"] }, actions: [] },
      { level: "warn", message: "Could not save b.json: EACCES", text: { message: "Could not save {0}: {1}", args: ["b.json", "EACCES"] }, actions: [] },
    ]);
  });

  it("saves nothing for a click that matches no pending approval", async () => {
    const { answer } = approvalSetup();

    await answer("gone");

    expect(syncRules).not.toHaveBeenCalled();
  });

  describe("on a control-file prompt", () => {
    const controlFile = { kind: "hooks" as const, path: "/home/.damocles/hooks.json", reason: l("This command writes to a file of commands that run on their own each time the agent uses a tool.") };
    const controlCall = (toolUseID: string) => ({ ...shellCall(toolUseID), controlFile });
    const COMMAND = { command: "echo x >> ~/.damocles/hooks.json" };

    function controlSetup() {
      syncRules.mockClear();
      const state = new PermissionState();
      state.workspacePath = "/folder-a";
      const posted: ExtensionToWebviewMessage[] = [];
      const manager = new ApprovalManager(state, { closeDiffView: async () => undefined } as unknown as DiffManager, () => (msg: ExtensionToWebviewMessage) => { posted.push(msg); });
      const { deps, ctx } = setup();
      const permissionHandler = { resolveApproval: manager.resolveApproval.bind(manager), savingPermissionRules: vi.fn() };
      const answer = (toolUseId: string, updatedPermissions?: PermissionUpdate[]) => createPermissionHandlers(deps).approveEdit!(
        { type: "approveEdit", toolUseId, approved: true, ...(updatedPermissions ? { updatedPermissions } : {}) } as never,
        { ...ctx, permissionHandler } as unknown as HandlerContext,
      );
      const asked = () => posted.flatMap((msg) => (msg.type === "requestPermission" ? [[msg.toolUseId, msg.controlFile?.kind, msg.suggestions]] : []));
      return { manager, permissionHandler, answer, asked };
    }

    it.each<[string, PermissionUpdate[]]>([
      ["a rule", RULE],
      ["a mode switch", [{ type: "setMode", mode: "acceptEdits", destination: "session" }]],
    ])("applies a Yes carrying %s as a rejection and saves nothing", async (_label, updatedPermissions) => {
      const { manager, permissionHandler, answer } = controlSetup();
      const toolCall = manager.handleShellPermission("Bash", COMMAND, controlCall("t1"));

      await answer("t1", updatedPermissions);

      expect((await toolCall).behavior).toBe("deny");
      expect(syncRules).not.toHaveBeenCalled();
      expect(permissionHandler.savingPermissionRules).not.toHaveBeenCalled();
    });

    it("runs a plain Yes once, offers no rule, and the next call asks again", async () => {
      const { manager, answer, asked } = controlSetup();
      const first = manager.handleShellPermission("Bash", COMMAND, controlCall("t1"));
      await answer("t1");
      expect((await first).behavior).toBe("allow");

      void manager.handleShellPermission("Bash", COMMAND, controlCall("t2"));
      expect(asked()).toEqual([["t1", "hooks", undefined], ["t2", "hooks", undefined]]);
      expect(syncRules).not.toHaveBeenCalled();
    });
  });
});

describe("resolveDesignApproval", () => {
  const ask = { designId: "contacts-abcd1234", summary: "s", previousVersion: null, changes: [], warnings: [], decisions: [], screens: [], hasParent: true };

  function approvalPrompt() {
    const { deps, ctx } = setup();
    const permissionHandler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    const posted: ExtensionToWebviewMessage[] = [];
    permissionHandler.setPostMessage((m) => posted.push(m));
    const answer = permissionHandler.requestDesignApproval(ask, new AbortController().signal);
    const request = posted.find((m): m is Extract<ExtensionToWebviewMessage, { type: "requestDesignApproval" }> => m.type === "requestDesignApproval")!;
    const send = (message: Record<string, unknown>) =>
      createPermissionHandlers(deps).resolveDesignApproval!({ type: "resolveDesignApproval", promptId: request.promptId, ...message } as never, { ...ctx, permissionHandler } as HandlerContext);
    return { permissionHandler, posted, answer, request, send };
  }

  it("ignores a request for changes with no note and an unknown choice, and keeps the prompt open", async () => {
    const { permissionHandler, posted, send } = approvalPrompt();
    await send({ choice: "changes" });
    await send({ choice: "changes", feedback: "   " });
    await send({ choice: "maybe" });
    await send({ choice: "changes", feedback: 42 });
    expect(permissionHandler.pendingPrompts().map((p) => p.kind)).toEqual(["designApproval"]);
    expect(posted.some((m) => m.type === "designApprovalClosed")).toBe(false);
  });

  it("passes the note of a request for changes on, and closes the prompt on every view", async () => {
    const { posted, answer, request, send } = approvalPrompt();
    await send({ choice: "changes", feedback: "Bigger buttons." });
    expect(await answer).toEqual({ choice: "changes", feedback: "Bigger buttons." });
    expect(posted.at(-1)).toEqual({ type: "designApprovalClosed", promptId: request.promptId });
  });

  it("passes approve and stop on", async () => {
    const approved = approvalPrompt();
    await approved.send({ choice: "approve" });
    expect(await approved.answer).toEqual({ choice: "approve" });
    const stopped = approvalPrompt();
    await stopped.send({ choice: "stop" });
    expect(await stopped.answer).toEqual({ choice: "stop" });
  });
});

describe("the theme cards' answers", () => {
  const SHA = "a".repeat(64);

  function themeHandlers() {
    const { deps, ctx } = setup();
    const permissionHandler = {
      resolveThemeChange: vi.fn(),
      setThemeShowInWindow: vi.fn(),
      resolveThemeScreenshot: vi.fn(),
      revokeScreenshotGrant: vi.fn(),
      resolveThemeInstall: vi.fn(),
      allowThemeInstallFlash: vi.fn(),
    };
    const handlers = createPermissionHandlers(deps);
    const send = (message: Record<string, unknown>) =>
      handlers[message["type"] as keyof typeof handlers]!(message as never, { ...ctx, permissionHandler } as unknown as HandlerContext);
    return { permissionHandler, send };
  }

  it("resolveThemeChange passes each choice on with its note, and refuses a malformed id, choice or note", async () => {
    const { permissionHandler, send } = themeHandlers();
    for (const bad of [{ promptId: 7, choice: "apply" }, { promptId: "p", choice: "approve" }, { promptId: "p" }, { promptId: "p", choice: "change", note: 42 }, { promptId: "p", choice: "change", note: null }]) {
      await send({ type: "resolveThemeChange", ...bad });
    }
    expect(permissionHandler.resolveThemeChange).not.toHaveBeenCalled();
    await send({ type: "resolveThemeChange", promptId: "p", choice: "apply" });
    await send({ type: "resolveThemeChange", promptId: "p", choice: "discard" });
    await send({ type: "resolveThemeChange", promptId: "p", choice: "change", note: "Warmer." });
    expect(permissionHandler.resolveThemeChange.mock.calls).toEqual([["p", "apply", undefined], ["p", "discard", undefined], ["p", "change", "Warmer."]]);
  });

  it("takes a free-text answer no longer than its input holds, for a theme note, a design approval's note and an approval's feedback", async () => {
    const { deps, ctx } = setup();
    const permissionHandler = { resolveThemeChange: vi.fn(), resolveDesignApproval: vi.fn(), resolveApproval: vi.fn(async () => null) };
    const handlers = createPermissionHandlers(deps);
    const context = { ...ctx, permissionHandler } as unknown as HandlerContext;
    const longest = "x".repeat(MAX_PROMPT_ANSWER_CHARS);
    for (const text of [longest, `${longest}x`]) {
      await handlers.resolveThemeChange!({ type: "resolveThemeChange", promptId: "p", choice: "change", note: text }, context);
      await handlers.resolveDesignApproval!({ type: "resolveDesignApproval", promptId: "p", choice: "changes", feedback: text }, context);
      await handlers.approveEdit!({ type: "approveEdit", toolUseId: "t", approved: false, customMessage: text }, context);
    }
    expect(permissionHandler.resolveThemeChange.mock.calls).toEqual([["p", "change", longest]]);
    expect(permissionHandler.resolveDesignApproval.mock.calls).toEqual([["p", "changes", longest]]);
    expect(permissionHandler.resolveApproval.mock.calls).toEqual([["t", false, { customMessage: longest }]]);
  });

  it("setThemeShowInWindow passes a boolean on, and nothing else", async () => {
    const { permissionHandler, send } = themeHandlers();
    for (const bad of [{ promptId: 7, on: true }, { promptId: "p", on: "true" }, { promptId: "p" }, { promptId: "p", on: 1 }]) await send({ type: "setThemeShowInWindow", ...bad });
    expect(permissionHandler.setThemeShowInWindow).not.toHaveBeenCalled();
    await send({ type: "setThemeShowInWindow", promptId: "p", on: true });
    await send({ type: "setThemeShowInWindow", promptId: "p", on: false });
    expect(permissionHandler.setThemeShowInWindow.mock.calls).toEqual([["p", true], ["p", false]]);
  });

  it("resolveThemeScreenshot passes Allow, Allow for this chat and Deny on, and no other choice", async () => {
    const { permissionHandler, send } = themeHandlers();
    for (const bad of [{ promptId: 7, choice: "allow" }, { promptId: "p", choice: "yes" }, { promptId: "p", choice: true }, { promptId: "p" }]) await send({ type: "resolveThemeScreenshot", ...bad });
    expect(permissionHandler.resolveThemeScreenshot).not.toHaveBeenCalled();
    await send({ type: "resolveThemeScreenshot", promptId: "p", choice: "allow" });
    await send({ type: "resolveThemeScreenshot", promptId: "p", choice: "allowChat" });
    await send({ type: "resolveThemeScreenshot", promptId: "p", choice: "deny" });
    expect(permissionHandler.resolveThemeScreenshot.mock.calls).toEqual([["p", "allow"], ["p", "allowChat"], ["p", "deny"]]);
  });

  it("revokeThemeScreenshotGrant ends the panel's grant, whichever chat it names", async () => {
    const { permissionHandler, send } = themeHandlers();
    await send({ type: "revokeThemeScreenshotGrant", chat: "another" });
    expect(permissionHandler.revokeScreenshotGrant.mock.calls).toEqual([[]]);
  });

  it("resolveThemeInstall passes Cancel on as the choice alone, and Install only with a boolean arrangement and a known clash choice", async () => {
    const { permissionHandler, send } = themeHandlers();
    const bad = [
      { promptId: 7, choice: "cancel" },
      { promptId: "p", choice: "later" },
      { promptId: "p", choice: "install" },
      { promptId: "p", choice: "install", useArrangement: "yes" },
      { promptId: "p", choice: "install", useArrangement: true, onClash: "overwrite" },
      { promptId: "p", choice: "install", useArrangement: true, onClash: null },
    ];
    for (const message of bad) await send({ type: "resolveThemeInstall", ...message });
    expect(permissionHandler.resolveThemeInstall).not.toHaveBeenCalled();
    await send({ type: "resolveThemeInstall", promptId: "p", choice: "cancel", useArrangement: true, onClash: "replace" });
    await send({ type: "resolveThemeInstall", promptId: "p", choice: "install", useArrangement: true });
    await send({ type: "resolveThemeInstall", promptId: "p", choice: "install", useArrangement: false, onClash: "keepBoth" });
    await send({ type: "resolveThemeInstall", promptId: "p", choice: "install", useArrangement: false, onClash: "replace" });
    expect(permissionHandler.resolveThemeInstall.mock.calls).toEqual([
      ["p", { choice: "cancel" }],
      ["p", { choice: "install", useArrangement: true }],
      ["p", { choice: "install", onClash: "keepBoth", useArrangement: false }],
      ["p", { choice: "install", onClash: "replace", useArrangement: false }],
    ]);
  });

  it("allowThemeInstallFlash passes the card and the file on, and refuses an id or a hash that is not a string", async () => {
    const { permissionHandler, send } = themeHandlers();
    for (const bad of [{ promptId: 7, installId: "i", sha256: SHA }, { promptId: "p", installId: 7, sha256: SHA }, { promptId: "p", sha256: SHA }, { promptId: "p", installId: "i", sha256: 7 }, { promptId: "p", installId: "i" }]) {
      await send({ type: "allowThemeInstallFlash", ...bad });
    }
    expect(permissionHandler.allowThemeInstallFlash).not.toHaveBeenCalled();
    await send({ type: "allowThemeInstallFlash", promptId: "p", installId: "i", sha256: SHA });
    expect(permissionHandler.allowThemeInstallFlash.mock.calls).toEqual([["p", SHA]]);
  });
});
