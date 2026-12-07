import { describe, expect, it } from "vitest";
import { ConfigManager } from "../config-manager";
import { createFakePlatform, type FakePlatformInit } from "../../../../../__mocks__/fake-platform";
import type { ExtensionToWebviewMessage } from "../../../../../shared/types/messages";

const permStub = { getPermissionMode: () => "default", getDangerouslySkipPermissions: () => false } as never;

const settingsInit: NonNullable<FakePlatformInit["settings"]> = {
  user: { "damocles.maxIndexedFiles": 5, "damocles.model": "user-model" },
  project: { "damocles.model": "project-model", "damocles.debug": true },
  local: { "damocles.debug": false },
  scopeFiles: { user: "/home/.damocles/settings.json", project: "/ws/.damocles/settings.json", local: "/ws/.damocles/settings.local.json" },
};

async function settingsUpdate(settingsSources: boolean): Promise<Extract<ExtensionToWebviewMessage, { type: "settingsUpdate" }>> {
  const platform = createFakePlatform({ settings: settingsInit, capabilities: { settingsSources } });
  const posted: ExtensionToWebviewMessage[] = [];
  await new ConfigManager((_host, message) => posted.push(message), platform).sendCurrentSettings({} as never, permStub, undefined);
  const found = posted.find((m) => m.type === "settingsUpdate");
  if (found?.type !== "settingsUpdate") throw new Error("no settingsUpdate posted");
  return found;
}

describe("settingsUpdate settingSources", () => {
  it("names the project or local file behind every contributed key that one supplies, with the value that file holds", async () => {
    const message = await settingsUpdate(true);
    expect(message.settingSources).toStrictEqual({
      "damocles.model": { scope: "project", path: "/ws/.damocles/settings.json", value: "project-model" },
      "damocles.debug": { scope: "local", path: "/ws/.damocles/settings.local.json", value: false },
    });
  });

  it("names the file of a retired notice switch for each switch it supplies, as the values sent read it", async () => {
    const platform = createFakePlatform({
      settings: {
        project: { "damocles.notices.compactionCosts": false },
        local: { "damocles.showCacheMissNotices": true },
        scopeFiles: { project: "/ws/.damocles/settings.json", local: "/ws/.damocles/settings.local.json" },
      },
      capabilities: { settingsSources: true },
    });
    const posted: ExtensionToWebviewMessage[] = [];
    await new ConfigManager((_host, message) => posted.push(message), platform).sendCurrentSettings({} as never, permStub, undefined);
    const message = posted.find((m) => m.type === "settingsUpdate");
    if (message?.type !== "settingsUpdate") throw new Error("no settingsUpdate posted");
    const local = { scope: "local", path: "/ws/.damocles/settings.local.json", value: true };
    expect(message.settingSources).toStrictEqual({ "damocles.notices.cacheMisses": local, "damocles.notices.cacheWarming": local, "damocles.notices.compactionCosts": local });
    expect(message.settings.notices).toStrictEqual({ cacheMisses: true, cacheWarming: true, compactionCosts: true, reasoningDrops: true });
  });

  it("is absent when the host does not show setting sources (VS Code)", async () => {
    const message = await settingsUpdate(false);
    expect("settingSources" in message).toBe(false);
  });
});
