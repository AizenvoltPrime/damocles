import * as fs from "fs";
import * as path from "path";
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";

/** What the provider does when a workspace folder leaves: its resources go after its sessions, and the lists follow. */
const { tmpRoot, fakeHome, folderA, folderB } = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const nodeFs = require("fs") as typeof import("fs");
  const nodeOs = require("os") as typeof import("os");
  const nodePath = require("path") as typeof import("path");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "dam-folder-release-"));
  return {
    tmpRoot: root,
    fakeHome: nodePath.join(root, "home"),
    folderA: nodePath.join(root, "home", "A"),
    folderB: nodePath.join(root, "home", "B"),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("os")>();
  return { ...actual, homedir: () => fakeHome };
});

import { ChatPanelProvider } from "../index";
import { installFakePlatform, type FakePlatform } from "../../../__mocks__/fake-platform";
import { PiRuntime } from "../../pi-session/pi-runtime";
import { folderKey } from "../../workspace-folders/folder-key";
import type { WorkspaceFolderRegistry } from "../../workspace-folders/folder-registry";
import type { MemoryService } from "../../memory";
import type { StorageManager } from "../storage-manager";
import type { WorkspaceManager } from "../workspace-manager";

interface Internals {
  folderRegistry: WorkspaceFolderRegistry;
  memoryService: MemoryService;
  storageManager: StorageManager;
  workspaceManager: WorkspaceManager;
  sessionManager: { createSessionForPanel: (...args: unknown[]) => Promise<unknown> };
  releaseFolder: (key: string) => Promise<void>;
  panelManager: { getPanels: () => Map<string, unknown> };
}

let platform: FakePlatform;
let provider: ChatPanelProvider | null;

/** Replace the open folders, firing the folder change event. */
function setFolders(paths: string[]): void {
  platform.workspaceFolders.setFolders(paths.map((p) => ({ fsPath: p, name: path.basename(p) })));
}

function createProvider(): Internals {
  provider = new ChatPanelProvider(platform, { subscriptions: [] });
  return provider as unknown as Internals;
}

function attachPanel(internals: Internals, panelId: string, fsPath: string, dispose: () => Promise<void>): void {
  internals.panelManager.getPanels().set(panelId, {
    host: { postMessage: async () => true, close: () => {}, setFolderLabel: () => {} },
    session: { dispose, hasConversation: () => false, persistenceSessionId: null, setActivityListener: () => {}, setTurnSettledListener: () => {}, setChatChangesListener: () => {} },
    folder: { key: folderKey(fsPath), fsPath, name: path.basename(fsPath), label: path.basename(fsPath), projectScope: true },
    permissionHandler: { dispose: async () => {} },
    ideContextManager: { dispose: () => {} },
    disposables: [],
  });
}

beforeEach(() => {
  provider = null;
  fs.mkdirSync(folderA, { recursive: true });
  fs.mkdirSync(folderB, { recursive: true });
  platform = installFakePlatform();
});

afterEach(async () => {
  await provider?.dispose();
  vi.restoreAllMocks();
  setFolders([]);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("a folder leaving the workspace", () => {
  it("releases its resources only after the sessions running there are disposed", async () => {
    setFolders([folderA, folderB]);
    const internals = createProvider();
    internals.sessionManager.createSessionForPanel = async () => { throw new Error("no session in this test"); };
    let finishDispose!: () => void;
    const disposing = new Promise<void>((resolve) => { finishDispose = resolve; });
    const dispose = vi.fn(() => disposing);
    attachPanel(internals, "p1", folderB, dispose);
    const release = vi.spyOn(internals.workspaceManager, "disposeFolder");

    setFolders([folderA]);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(release).not.toHaveBeenCalled();

    finishDispose();
    await vi.waitFor(() => expect(release).toHaveBeenCalledWith(folderKey(folderB)));
  });

  it("runs every release step even when one of them fails", async () => {
    setFolders([folderA, folderB]);
    const internals = createProvider();
    const disposeFolder = vi.fn(async () => {});
    vi.spyOn(PiRuntime, "exists", "get").mockReturnValue(true);
    vi.spyOn(PiRuntime, "get").mockReturnValue({ disposeFolder } as never);
    const workspaceDispose = vi.spyOn(internals.workspaceManager, "disposeFolder").mockImplementation(() => { throw new Error("workspace dispose failed"); });

    await expect(internals.releaseFolder(folderKey(folderB))).resolves.toBeUndefined();

    expect(workspaceDispose).toHaveBeenCalledWith(folderKey(folderB));
    expect(disposeFolder).toHaveBeenCalledWith(folderKey(folderB));
  });

  it("re-lists sessions and memory roots, but not when only the default folder changed", async () => {
    setFolders([folderA, folderB]);
    const internals = createProvider();
    const reload = vi.spyOn(internals.storageManager, "reloadFolders").mockResolvedValue();
    const roots = vi.spyOn(internals.memoryService, "setWorkspaceRoots");

    await internals.folderRegistry.setDefault(folderKey(folderB));
    expect(reload).not.toHaveBeenCalled();
    expect(roots).not.toHaveBeenCalled();

    setFolders([folderA]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(roots).toHaveBeenCalledWith([folderA]);
  });
});
