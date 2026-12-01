import { join } from "node:path";
import tarballChecksums from "./tarball-checksums.json" with { type: "json" };

// scripts/generate-voice-locks.ts imports this module: relative imports name the `.ts` file, and only erasable syntax.

export type PbsTriple = "x86_64-pc-windows-msvc" | "x86_64-unknown-linux-gnu" | "aarch64-apple-darwin";

export type VoiceRuntimePlatform = { platform: NodeJS.Platform; arch: NodeJS.Architecture; pbsTriple: PbsTriple };

// Each pair needs a checksum per release in tarball-checksums.json and a lock per Python version and torch channel; see docs/voice-jarvis-mode.md "Python and platforms".
export const VOICE_RUNTIME_PLATFORMS: readonly VoiceRuntimePlatform[] = [
  { platform: "win32", arch: "x64", pbsTriple: "x86_64-pc-windows-msvc" },
  { platform: "linux", arch: "x64", pbsTriple: "x86_64-unknown-linux-gnu" },
  { platform: "darwin", arch: "arm64", pbsTriple: "aarch64-apple-darwin" },
];

export type TorchChannel = "cu121" | "cu118" | "cpu";

/** The torch channels the installer can pick on `platform`; `detectGpu` reports no CUDA on macOS. */
export function torchChannelsOn(platform: NodeJS.Platform): readonly TorchChannel[] {
  return platform === "darwin" ? ["cpu"] : ["cpu", "cu121", "cu118"];
}

export function torchIndexUrl(channel: TorchChannel): string {
  return `https://download.pytorch.org/whl/${channel}`;
}

/** "3.11" of "3.11.10". */
export function pythonMinorOf(version: string): string {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (match === null) throw new Error(`Not a Python version: ${version}`);
  return `${match[1]}.${match[2]}`;
}

type ChecksumsFile = { releases: Array<{ python_version: string; checksums: Record<string, string> }> };

/** The Python versions of `triple`'s python-build-standalone releases, one full version per minor, in release order. */
export function pythonVersionsFor(triple: PbsTriple): string[] {
  const byMinor = new Map<string, string>();
  for (const release of (tarballChecksums as ChecksumsFile).releases) {
    if (release.checksums[triple] === undefined) continue;
    const minor = pythonMinorOf(release.python_version);
    if (!byMinor.has(minor)) byMinor.set(minor, release.python_version);
  }
  return [...byMinor.values()];
}

export type VoiceLockVariant = { pbsTriple: PbsTriple; pythonVersion: string; channel: TorchChannel };

/** Every install the installer can run: each supported platform, Python minor of its releases and torch channel. */
export function voiceLockVariants(): VoiceLockVariant[] {
  return VOICE_RUNTIME_PLATFORMS.flatMap(({ platform, pbsTriple }) =>
    pythonVersionsFor(pbsTriple).flatMap((pythonVersion) =>
      torchChannelsOn(platform).map((channel) => ({ pbsTriple, pythonVersion, channel })),
    ),
  );
}

/** The locks' folder below Damocles' install folder (the repository root in a checkout). */
export const VOICE_LOCK_DIR: string = join("python", "damocles_voice_sidecar", "locks");

const lockBaseName = (variant: VoiceLockVariant): string =>
  `${variant.pbsTriple}-py${pythonMinorOf(variant.pythonVersion).replace(".", "")}-${variant.channel}`;

/** Every package of the install, the build tools included. */
export function packagesLockName(variant: VoiceLockVariant): string {
  return `${lockBaseName(variant)}.txt`;
}

/** pip, setuptools, wheel and the sdists' build dependencies at the packages lock's versions, installed before it. */
export function buildLockName(variant: VoiceLockVariant): string {
  return `${lockBaseName(variant)}-build.txt`;
}

/** What one install runs pip on: two hash-pinned locks and the index the torch wheels of its channel come from. */
export type VoiceLocks = { build: string; packages: string; torchIndexUrl: string };

export function voiceLocksIn(lockDir: string, variant: VoiceLockVariant): VoiceLocks {
  return {
    build: join(lockDir, buildLockName(variant)),
    packages: join(lockDir, packagesLockName(variant)),
    torchIndexUrl: torchIndexUrl(variant.channel),
  };
}
