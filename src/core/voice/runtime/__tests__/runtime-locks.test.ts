import { access } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../../__mocks__/source-tree";
import { detectGpu } from "../gpu-detect";
import { getPbsCandidates } from "../python-installer";
import {
  VOICE_LOCK_DIR,
  VOICE_RUNTIME_PLATFORMS,
  torchChannelsOn,
  voiceLockVariants,
  voiceLocksIn,
} from "../runtime-locks";

describe("the voice runtime's lock variants", () => {
  it("are every supported platform with each torch channel its GPU detection can pick, for the bundled CPython", () => {
    expect(voiceLockVariants().map(({ pbsTriple, pythonVersion, channel }) => `${pbsTriple} ${pythonVersion} ${channel}`)).toEqual([
      "x86_64-pc-windows-msvc 3.11.10 cpu",
      "x86_64-pc-windows-msvc 3.11.10 cu121",
      "x86_64-pc-windows-msvc 3.11.10 cu118",
      "x86_64-unknown-linux-gnu 3.11.10 cpu",
      "x86_64-unknown-linux-gnu 3.11.10 cu121",
      "x86_64-unknown-linux-gnu 3.11.10 cu118",
      "aarch64-apple-darwin 3.11.10 cpu",
    ]);
  });

  it("offer macOS only the CPU channel, as GPU detection reports no CUDA there", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      expect(await detectGpu()).toEqual({ kind: "cpu", reason: "macos" });
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
    expect(torchChannelsOn("darwin")).toEqual(["cpu"]);
  });

  // The installer picks a lock by its host, the Python of each release it may download and the torch channel.
  it.each(VOICE_RUNTIME_PLATFORMS.flatMap(({ platform, arch, pbsTriple }) =>
    getPbsCandidates(platform, arch).flatMap(({ pythonVersion }) =>
      torchChannelsOn(platform).map((channel) => [platform, arch, pythonVersion, channel, pbsTriple] as const),
    ),
  ))("has both locks committed for %s %s, Python %s, torch %s", async (_platform, _arch, pythonVersion, channel, pbsTriple) => {
    const locks = voiceLocksIn(join(REPO_ROOT, VOICE_LOCK_DIR), { pbsTriple, pythonVersion, channel });
    await expect(access(locks.build)).resolves.toBeUndefined();
    await expect(access(locks.packages)).resolves.toBeUndefined();
    expect(locks.torchIndexUrl).toBe(`https://download.pytorch.org/whl/${channel}`);
  });
});
