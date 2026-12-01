import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakePlatform } from "../../../../__mocks__/fake-platform";
import { REPO_ROOT } from "../../../../__mocks__/source-tree";
import type { InstallAllOptions } from "../index";
import type { GpuDetection } from "../gpu-detect";
import { VOICE_LOCK_DIR, torchChannelsOn, voiceLocksIn, type TorchChannel } from "../runtime-locks";
import { requireVoiceRuntimePlatform } from "../supported-platforms";

const calls = vi.hoisted(() => ({
  pip: vi.fn(),
  extract: vi.fn(async () => ({ pythonExe: "python", pythonHomeDir: "python" })),
  venv: vi.fn(async (_opts?: { venvDir: string }) => "venv-python"),
  smoke: vi.fn(async () => ({ ok: true })),
  installed: vi.fn(async () => ({ present: false })),
  channel: vi.fn(async (): Promise<string | null> => null),
}));
vi.mock("../gpu-detect", () => ({ detectGpu: async () => ({ kind: "cpu", reason: "no-smi" }) }));
vi.mock("../smoke-check", () => ({ runImportSmokeCheck: calls.smoke }));
vi.mock("../compiler-check", async (importOriginal) => ({ ...(await importOriginal<object>()), ensureCxxToolchain: async () => null }));
vi.mock("../system-libs-check", async (importOriginal) => ({ ...(await importOriginal<object>()), ensurePortAudio: async () => undefined }));
vi.mock("../../../disk-space", () => ({ checkDiskSpace: async () => ({ ok: true, freeBytes: 1e12, requiredBytes: 1 }) }));
vi.mock("../installed-runtime", () => ({ detectInstalledRuntime: calls.installed, detectInstalledTorchChannel: calls.channel }));
vi.mock("../python-installer", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  downloadAndExtractPython: calls.extract,
  createVenv: calls.venv,
  installPipRequirements: calls.pip,
}));

const { VoiceRuntimeInstaller, getDefaultRuntimePaths } = await import("../index");
const { getPbsCandidates } = await import("../python-installer");

const noExtractWorker = (): never => {
  throw new Error("these tests never extract");
};
const noModelsMissing = { missing: async () => [], download: async () => undefined };
const { pbsTriple: HOST_TRIPLE } = requireVoiceRuntimePlatform(process.platform, process.arch);
const PYTHON_VERSION = getPbsCandidates(process.platform, process.arch)[0]!.pythonVersion;
const hostLocks = (lockDir: string, channel: TorchChannel) => voiceLocksIn(lockDir, { pbsTriple: HOST_TRIPLE, pythonVersion: PYTHON_VERSION, channel });

describe("a full voice runtime install without its requirements file", () => {
  let tmp: string;

  beforeEach(async () => {
    installFakePlatform();
    tmp = await mkdtemp(join(tmpdir(), "damocles-install-requirements-"));
  });

  afterEach(async () => {
    vi.clearAllMocks();
    calls.smoke.mockImplementation(async () => ({ ok: true }));
    calls.installed.mockImplementation(async () => ({ present: false }));
    calls.channel.mockImplementation(async () => null);
    await rm(tmp, { recursive: true, force: true });
  });

  function install(opts: Partial<InstallAllOptions>) {
    return new VoiceRuntimeInstaller(getDefaultRuntimePaths(join(tmp, "voice")), noExtractWorker, noModelsMissing).installAll({ allowInstall: true, ...opts });
  }

  it("says it was started without the install folder when neither a file nor the folder is given", async () => {
    const result = await install({});

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toEqual({ message: "The voice installer was started without Damocles' install folder, so it cannot find its requirements file." });
    expect(calls.pip).not.toHaveBeenCalled();
  });

  it("names the lock the install folder lacks", async () => {
    const result = await install({ extensionRoot: tmp });

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toEqual({
      message: "The voice requirements file was not found at {0}. Reinstall Damocles.",
      args: [hostLocks(join(tmp, "python", "damocles_voice_sidecar", "locks"), "cpu").build],
    });
    expect(calls.pip).not.toHaveBeenCalled();
  });

  it("names the lock a given lock folder lacks", async () => {
    const missing = join(tmp, "missing-locks");

    const result = await install({ lockDir: missing });

    expect(result.errorMessage).toEqual({ message: "The voice requirements file was not found at {0}. Reinstall Damocles.", args: [hostLocks(missing, "cpu").build] });
    expect(calls.pip).not.toHaveBeenCalled();
  });

  async function installedRuntimeMarker(): Promise<string> {
    const runtimeDir = join(tmp, "voice", "runtime");
    await mkdir(runtimeDir, { recursive: true });
    const marker = join(runtimeDir, "marker.txt");
    await writeFile(marker, "installed");
    calls.installed.mockImplementation(async () => ({ present: true }));
    return marker;
  }

  function expectNothingInstalled(): void {
    expect(calls.extract).not.toHaveBeenCalled();
    expect(calls.venv).not.toHaveBeenCalled();
    expect(calls.pip).not.toHaveBeenCalled();
  }

  it("keeps an installed runtime whose torch channel no longer fits", async () => {
    const marker = await installedRuntimeMarker();
    calls.channel.mockImplementation(async () => "cu121");

    const result = await install({ extensionRoot: tmp });

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toMatchObject({ message: "The voice requirements file was not found at {0}. Reinstall Damocles." });
    expect(await readFile(marker, "utf8")).toBe("installed");
    expectNothingInstalled();
  });

  it("keeps an installed runtime whose smoke check fails", async () => {
    const marker = await installedRuntimeMarker();
    calls.smoke.mockImplementation(async () => ({ ok: false }));

    const result = await install({ extensionRoot: tmp });

    expect(result.ok).toBe(false);
    expect(result.errorMessage).toMatchObject({ message: "The voice requirements file was not found at {0}. Reinstall Damocles." });
    expect(await readFile(marker, "utf8")).toBe("installed");
    expect(calls.smoke).not.toHaveBeenCalled();
    expectNothingInstalled();
  });
});

describe("the locks a voice runtime install hands pip", () => {
  const lockDir = join(REPO_ROOT, VOICE_LOCK_DIR);
  let tmp: string;

  beforeEach(async () => {
    installFakePlatform();
    tmp = await mkdtemp(join(tmpdir(), "damocles-install-locks-"));
    calls.venv.mockImplementation(async (opts?: { venvDir: string }) => {
      await mkdir(opts!.venvDir, { recursive: true });
      await writeFile(join(opts!.venvDir, "pyvenv.cfg"), `home = python\nversion = ${PYTHON_VERSION}\n`);
      return "venv-python";
    });
  });

  afterEach(async () => {
    vi.clearAllMocks();
    calls.venv.mockImplementation(async () => "venv-python");
    calls.installed.mockImplementation(async () => ({ present: false }));
    calls.smoke.mockImplementation(async () => ({ ok: true }));
    await rm(tmp, { recursive: true, force: true });
  });

  const detectionFor = (channel: TorchChannel): GpuDetection =>
    channel === "cpu" ? { kind: "cpu", reason: "no-smi" } : { kind: "cuda", driverVersion: "550.00", torchWheelChannel: channel, smiPath: "nvidia-smi" };

  it.each(torchChannelsOn(process.platform))("are this host's and the venv's Python's, for the %s torch channel", async (channel) => {
    const installer = new VoiceRuntimeInstaller(getDefaultRuntimePaths(join(tmp, "voice")), noExtractWorker, noModelsMissing);
    vi.spyOn(installer, "detectDevice").mockResolvedValue(detectionFor(channel));

    const result = await installer.installAll({ allowInstall: true, lockDir });

    expect(result.ok).toBe(true);
    expect(calls.pip).toHaveBeenCalledTimes(1);
    expect(calls.pip.mock.calls[0]![0]).toMatchObject({ venvPython: "venv-python", locks: hostLocks(lockDir, channel) });
  });

  it("are the installed venv's when a repair reinstalls its packages", async () => {
    const paths = getDefaultRuntimePaths(join(tmp, "voice"));
    await mkdir(paths.venvDir, { recursive: true });
    await writeFile(join(paths.venvDir, "pyvenv.cfg"), `version_info = ${PYTHON_VERSION}.final.0\n`);
    calls.installed.mockImplementation(async () => ({ present: true }));
    calls.smoke.mockImplementationOnce(async () => ({ ok: false })).mockImplementation(async () => ({ ok: true }));

    const result = await new VoiceRuntimeInstaller(paths, noExtractWorker, noModelsMissing).installAll({ allowInstall: true, lockDir });

    expect(result.ok).toBe(true);
    expect(calls.pip.mock.calls.map(([opts]) => (opts as { locks: unknown }).locks)).toEqual([hostLocks(lockDir, "cpu")]);
    expect(calls.extract).not.toHaveBeenCalled();
  });
});
