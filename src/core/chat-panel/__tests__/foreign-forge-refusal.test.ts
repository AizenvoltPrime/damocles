import * as fs from "fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { tmpRoot, fakeHome, fakeWorkspace } = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require("fs") as typeof import("fs");
  const nodeOs = require("os") as typeof import("os");
  const nodePath = require("path") as typeof import("path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "dam-foreign-forge-"));
  return { tmpRoot: root, fakeHome: nodePath.join(root, "home"), fakeWorkspace: nodePath.join(root, "home", "workspace") };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: () => fakeHome };
});

import { ChatPanelProvider } from "../index";
import { foreignRefusalKey } from "../message-router/handlers/forge-refused-handlers";
import { installFakePlatform } from "../../../__mocks__/fake-platform";
import { PiRuntime } from "../../pi-session/pi-runtime";
import type { Disposable } from "../../../platform/disposable";
import type { PanelHost } from "../../../platform/window-service";
import type { ForgeService } from "../../forge";
import type { ForgeToolAnswer, ForgeToolRequest } from "../../../shared/forge/tools";

// A remote chat's GitHub and GitLab call on this computer's core (user.forge.*): a refusal of the agent's call is recorded under
// the view's proxy for its notice's actions; a page's read has no card, so it records none.

const NO_ACCOUNT: ForgeToolAnswer = {
  text: "No account",
  isError: true,
  refusal: { serverId: "gitlab.com", serverLabel: "gitlab.com", project: "app", account: null, reason: "noAccount" },
};
const REQUEST: ForgeToolRequest = { tool: "ForgeIssues", input: {}, authorityKey: "ssh+prod-1", projectKey: "ssh+prod-1|/srv/app", project: "app", endpoints: [] };

let subscriptions: Disposable[];

beforeEach(() => {
  fs.mkdirSync(fakeWorkspace, { recursive: true });
  subscriptions = [];
});

afterEach(async () => {
  for (const subscription of subscriptions) subscription.dispose();
  await PiRuntime.disposeInstance();
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function provider() {
  const none = () => ({ dispose: () => undefined });
  const forge = {
    onChange: none,
    onMessage: none,
    onShellRefused: none,
    hasAccount: () => true,
    publish: vi.fn(),
    recordRefusal: vi.fn(),
    agentTool: vi.fn(async () => NO_ACCOUNT),
    agentToolTarget: vi.fn(async () => ({ ok: false as const, answer: NO_ACCOUNT })),
    agentToolApproval: vi.fn(async () => ({ ok: false as const, answer: NO_ACCOUNT })),
  };
  const platform = installFakePlatform({ folders: [{ fsPath: fakeWorkspace, name: "workspace" }] });
  const chat = new ChatPanelProvider(platform, {
    subscriptions,
    createCompassViews: () => ({ register: () => {}, setActive: () => {}, dispose: () => {} }),
    forge: forge as unknown as ForgeService,
  });
  chat.foreignViewAttached("remote-view", { postMessage: vi.fn(async () => true) } as unknown as PanelHost);
  forge.publish.mockClear();
  return { chat, forge };
}

describe("a remote chat's refused GitHub and GitLab call on this computer's core", () => {
  it("records the agent's refusal under the view's proxy, for the run, the target and the card", async () => {
    const { chat, forge } = provider();
    const signal = new AbortController().signal;
    await chat.relayedForgeTool({ request: REQUEST, viewId: "remote-view", toolCallId: "call-1" }, signal);
    await chat.relayedForgeDescribe({ request: REQUEST, viewId: "remote-view", toolCallId: "call-2", approval: false }, signal);
    await chat.relayedForgeDescribe({ request: REQUEST, viewId: "remote-view", toolCallId: "call-3", approval: true }, signal);
    expect(forge.recordRefusal.mock.calls.map((args) => [args[0], args[1]])).toEqual([
      [foreignRefusalKey("remote-view"), "call-1"],
      [foreignRefusalKey("remote-view"), "call-2"],
      [foreignRefusalKey("remote-view"), "call-3"],
    ]);
  });

  it("records no refusal for a page's read, which still gets its answer", async () => {
    const { chat, forge } = provider();
    const signal = new AbortController().signal;
    const request = { ...REQUEST, forPage: true as const };
    await expect(chat.relayedForgeDescribe({ request, viewId: "remote-view", toolCallId: "page-1", approval: false }, signal)).resolves.toEqual({ ok: false, answer: NO_ACCOUNT });
    await expect(chat.relayedForgeTool({ request, viewId: "remote-view", toolCallId: "page-1" }, signal)).resolves.toEqual(NO_ACCOUNT);
    expect(forge.recordRefusal).not.toHaveBeenCalled();
    expect(forge.publish).not.toHaveBeenCalled();
  });
});
