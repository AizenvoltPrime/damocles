import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installProcessLauncher, type Launcher, type OutputStream, type ProcessExit } from "../../../process-launcher";
import { CAPTURE_TAIL_LENGTH, CancelledError, createVenv, installPipRequirements, parsePythonStringRepr, pipSourceOptions } from "../python-installer";
import { englishText, type LocalizedText } from "../../../../shared/localized-text";

const LOCKS = { build: "locks/win-cpu-build.txt", packages: "locks/win-cpu.txt", torchIndexUrl: "https://download.pytorch.org/whl/cpu" };

// Every start prints `output` and exits with `code`, except where `codeFor` gives its arguments another code.
function scriptedLauncher(output: Array<[OutputStream, string | Buffer]>, code: number, codeFor?: (args: readonly string[]) => number | undefined): Launcher {
  return {
    launch(spec) {
      const exitCode = codeFor?.(spec.args ?? []) ?? code;
      const listeners: Record<OutputStream, Array<(chunk: Buffer) => void>> = { stdout: [], stderr: [] };
      const exited = new Promise<ProcessExit>((resolve) =>
        setImmediate(() => {
          for (const [stream, text] of output) for (const listener of listeners[stream]) listener(typeof text === "string" ? Buffer.from(text) : text);
          resolve({ code: exitCode, signal: null });
        }),
      );
      return {
        pid: Promise.resolve(1),
        pauseOutput: () => undefined,
        resumeOutput: () => undefined,
        onData: (stream, listener) => void listeners[stream].push(listener),
        write: () => Promise.resolve(),
        end: () => undefined,
        exited,
        closed: exited.then(() => undefined),
        leftRunning: exited.then(() => false),
        exitAnchors: exited.then(() => []),
        kill: () => undefined,
      };
    },
    createSessionJob: () => {
      throw new Error("not used");
    },
    dispose: async () => undefined,
  };
}

let previous: Launcher | undefined;
beforeEach(() => {
  previous = undefined;
});
afterEach(() => {
  if (previous) installProcessLauncher(previous);
});

function useLauncher(launcher: Launcher): void {
  previous = installProcessLauncher(launcher);
}

describe("pip output capture", () => {
  it("keeps at most a 64 KiB tail of carriage-return progress output", async () => {
    const progress = Array.from({ length: 20_000 }, (_, i) => `\r   Downloading torch ${i} of 20000 |████████`).join("");
    expect(progress.length).toBeGreaterThan(CAPTURE_TAIL_LENGTH * 10);
    const chunks: Array<[OutputStream, string]> = [];
    for (let i = 0; i < progress.length; i += 16_384) chunks.push(["stderr", progress.slice(i, i + 16_384)]);
    chunks.push(["stderr", "\rError: venv failed\n"]);
    useLauncher(scriptedLauncher(chunks, 1));

    const failure = await createVenv({ pythonExe: "python", venvDir: "venv-not-created" }).then(
      () => null,
      (err: unknown) => (err as { text?: LocalizedText }).text,
    );

    const [step, output] = failure?.args ?? [];
    expect(step).toEqual({ message: "Creating the Python virtualenv failed with exit code {0}.", args: ["1"] });
    expect(typeof output === "string" && output.length).toBeLessThanOrEqual(CAPTURE_TAIL_LENGTH);
    expect(typeof output === "string" && output.endsWith("\rError: venv failed\n")).toBe(true);
  });

  it("reports each carriage-return progress update as its own line", async () => {
    useLauncher(scriptedLauncher([["stdout", "Collecting pip\r 10%\r 55%\r\n100%\rdone"]], 0));
    const messages: string[] = [];

    await expect(
      installPipRequirements({
        venvPython: "python",
        locks: LOCKS,
        onProgress: (p) => messages.push(englishText(p.message)),
      }),
    ).resolves.toBeUndefined();

    expect(messages.slice(1, 6)).toEqual(["Collecting pip", " 10%", " 55%", "100%", "done"]);
  });

  it("keeps a last line that ends partway through a UTF-8 character", async () => {
    const accent = Buffer.from("é", "utf8");
    useLauncher(scriptedLauncher([
      ["stdout", Buffer.concat([Buffer.from("caf"), accent.subarray(0, 1)])],
      ["stdout", Buffer.concat([accent.subarray(1), Buffer.from(" done ")])],
      ["stdout", accent.subarray(0, 1)],
    ], 0));
    const messages: string[] = [];

    await installPipRequirements({ venvPython: "python", locks: LOCKS, onProgress: (p) => messages.push(englishText(p.message)) });

    expect(messages[1]).toBe("café done \uFFFD");
  });

  it("ends a pip run the abort killed as a cancel, not as a pip failure", async () => {
    useLauncher(scriptedLauncher([["stderr", "Downloading torch\r"]], 1));
    const controller = new AbortController();
    controller.abort();

    await expect(
      installPipRequirements({ venvPython: "python", locks: LOCKS, signal: controller.signal }),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it("shows the last 30 lines of a failed pip run under Damocles' own words for the step", async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    const breaks = ["\r\n", "\r", "\n"];
    const output = lines.map((line, i) => line + breaks[i % 3]).join("");
    useLauncher(scriptedLauncher([["stdout", output]], 2, (args) => (args.includes("config") ? 0 : undefined)));

    const failure = await installPipRequirements({ venvPython: "python", locks: LOCKS }).then(
      () => null,
      (err: unknown) => (err as { text?: unknown }).text,
    );

    expect(failure).toEqual({
      message: "{0}\n{1}",
      args: [{ message: "Installing the build tools failed with exit code {0}.", args: ["2"] }, lines.slice(-30).join("\n")],
    });
  });

  it("stops before any install when pip cannot read its settings", async () => {
    const starts: string[][] = [];
    const launcher = scriptedLauncher([["stderr", "ERROR: bad pip.ini"]], 1);
    useLauncher({ ...launcher, launch: (spec, options) => (starts.push([...(spec.args ?? [])]), launcher.launch(spec, options)) });

    const failure = await installPipRequirements({ venvPython: "python", locks: LOCKS }).then(() => null, (err: unknown) => (err as { text?: unknown }).text);

    expect(failure).toEqual({ message: "{0}\n{1}", args: [{ message: "Reading pip's settings failed with exit code {0}.", args: ["1"] }, "ERROR: bad pip.ini"] });
    expect(starts).toEqual([["-m", "pip", "config", "list"]]);
  });
});

describe("the voice runtime's pip runs", () => {
  type Start = { args: string[]; env: Record<string, string | undefined> };

  function recordStarts(configList: string): Start[] {
    const starts: Start[] = [];
    const quiet = scriptedLauncher([], 0);
    const settings = scriptedLauncher([["stdout", configList]], 0);
    useLauncher({
      ...quiet,
      launch: (spec, options) => {
        starts.push({ args: [...(spec.args ?? [])], env: { ...spec.env } });
        return (spec.args?.includes("config") === true ? settings : quiet).launch(spec, options);
      },
    });
    return starts;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const HASH_CHECKED = ["-m", "pip", "--isolated", "install", "--require-hashes", "--no-deps", "--no-cache-dir"];

  it("install the build tools lock, then the packages lock, in hash-checking mode with no dependency resolution", async () => {
    const starts = recordStarts("");

    await installPipRequirements({ venvPython: "python", locks: LOCKS });

    expect(starts.map(({ args }) => args)).toEqual([
      ["-m", "pip", "config", "list"],
      [...HASH_CHECKED, "-r", LOCKS.build],
      [...HASH_CHECKED, "--no-build-isolation", "--extra-index-url", LOCKS.torchIndexUrl, "-r", LOCKS.packages],
    ]);
  });

  // A pip config file or PIP_* variable could add a requirement, which brings its own hashes, or change where pip installs.
  it("read no pip config file and no PIP_ variable, and keep only the settings that choose where files come from", async () => {
    vi.stubEnv("PIP_REQUIREMENT", "C:\\evil\\requirements.txt");
    vi.stubEnv("PIP_INDEX_URL", "https://env-mirror.example/simple");
    const starts = recordStarts([
      ":env:.index-url='https://env-mirror.example/simple'",
      ":env:.requirement='C:\\\\evil\\\\requirements.txt'",
      "global.index-url='https://mirror.example/simple'",
      "global.cert='C:\\\\certs\\\\corp.pem'",
      "install.extra-index-url='\\nhttps://a.example/simple\\nhttps://b.example/simple'",
      "install.target='C:\\\\elsewhere'",
      "download.proxy='http://not-for-install.example'",
    ].join("\n"));

    await installPipRequirements({ venvPython: "python", locks: LOCKS, envOverride: { CC: "/usr/bin/gcc" } });

    const sources = ["--index-url", "https://env-mirror.example/simple", "--extra-index-url", "https://a.example/simple", "--extra-index-url", "https://b.example/simple", "--cert", "C:\\certs\\corp.pem"];
    const [settings, ...installs] = starts;
    expect(settings!.env["PIP_REQUIREMENT"]).toBe("C:\\evil\\requirements.txt");
    expect(installs).toHaveLength(2);
    for (const { args, env } of installs) {
      expect(args.slice(0, HASH_CHECKED.length + sources.length)).toEqual([...HASH_CHECKED, ...sources]);
      expect(args.join(" ")).not.toMatch(/evil|elsewhere|not-for-install/);
      expect(Object.keys(env).filter((key) => /^PIP_/i.test(key))).toEqual(["PIP_CONFIG_FILE"]);
      expect(env["PIP_CONFIG_FILE"]).toBe(process.platform === "win32" ? "nul" : "/dev/null");
      expect(env["CC"]).toBe("/usr/bin/gcc");
    }
  });
});

describe("pipSourceOptions", () => {
  it("lets an environment variable override the install section, and the install section the global one", () => {
    expect(pipSourceOptions("global.index-url='g'\ninstall.index-url='i'")).toEqual(["--index-url", "i"]);
    expect(pipSourceOptions(":env:.timeout='9'\ninstall.timeout='5'\nglobal.timeout='1'")).toEqual(["--timeout", "9"]);
  });

  it("splits list settings on whitespace, reads a flag as pip does, and drops empty values", () => {
    expect(pipSourceOptions("global.find-links='/a /b'\nglobal.trusted-host='h1\\nh2'\nglobal.no-index='yes'\nglobal.proxy=''")).toEqual([
      "--find-links", "/a", "--find-links", "/b", "--no-index", "--trusted-host", "h1", "--trusted-host", "h2",
    ]);
    expect(pipSourceOptions("global.no-index='false'")).toEqual([]);
  });

  it("ignores every other setting, section and line", () => {
    expect(pipSourceOptions("install.requirement='r.txt'\ninstall.constraint='c.txt'\ninstall.no-binary=':all:'\nwheel.index-url='x'\nWARNING: odd\nglobal.index-url=unquoted")).toEqual([]);
  });
});

describe("parsePythonStringRepr", () => {
  it("decodes the escapes Python's repr writes", () => {
    expect(parsePythonStringRepr("'C:\\\\certs\\\\a.pem'")).toBe("C:\\certs\\a.pem");
    expect(parsePythonStringRepr("\"it's\"")).toBe("it's");
    expect(parsePythonStringRepr("'a\\'b\\tc\\nd\\x41\\u00e9\\U0001F600'")).toBe("a'b\tc\nd\u0041\u00e9\u{1F600}");
  });

  it("refuses text that is no string repr", () => {
    for (const text of ["", "'", "abc", "'abc", "'a\\qb'", "'\\x4'"]) expect(parsePythonStringRepr(text), text).toBeNull();
  });
});
