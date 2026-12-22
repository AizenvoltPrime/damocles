import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { UserModelsStore } from "../../../../pi-session/user-models";

const H = vi.hoisted(() => ({ runtime: undefined as unknown, retired: false, userModelsChanged: undefined as (() => void) | undefined, authFileChanged: undefined as ((keySynced?: boolean, clientId?: string) => void) | undefined }));

// The handlers reach the store through PiRuntime; a real store on a temp agent dir stands behind a stand-in runtime.
vi.mock("../../../../pi-session/pi-runtime", () => ({
  PiRuntime: {
    exists: true,
    get: () => H.runtime,
    unlessRetired: () => (H.retired ? null : H.runtime),
    onUserModelsChange: (listener: () => void) => {
      H.userModelsChanged = listener;
      return () => {};
    },
    onClientAuthChange: () => () => {},
    onAuthFileChange: (listener: (keySynced?: boolean, clientId?: string) => void) => {
      H.authFileChanged = listener;
      return () => {};
    },
    onOpenAICredentialChange: () => () => {},
    onCustomProvidersSynced: () => () => {},
  },
}));

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../../../logger", () => ({ log: (...args: unknown[]) => void logged.push(args) }));

import { UserModelsStore as Store, buildClientModelsSource } from "../../../../pi-session/user-models";
import { createUserModelHandlers, parseRouterAction } from "../user-model-handlers";
import { withSettingsViewScope } from "../../../settings-view-scope";
import type { HandlerContext, HandlerDependencies } from "../../types";
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from "../../../../../shared/types/messages";
import type { LlamaRouterAction, UserModelProviderDraft, UserModelsState } from "../../../../../shared/user-models";
import type { EndpointRelayCalls, ViaHostEndpointTarget } from "../../../../../shared/endpoint-relay";
import { installFakePlatform, type FakePlatform } from "../../../../../__mocks__/fake-platform";
import { englishText } from "../../../../../shared/localized-text";
import { createFakeRemoteHost } from "../../../../../__mocks__/fake-remote-host";
import { runPin } from "../../../../client-snapshots";
import { installCopilotBillingDeps, type CopilotBillingDeps } from "../../../../pi-session/copilot-billing-deps";

/** A daemon's core whose messages come from `actor`. */
function remoteHostOf(actor: string) {
  const fake = createFakeRemoteHost();
  fake.setActor(actor);
  return fake.remote;
}

const CHAT_APIS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
const made: string[] = [];

interface Harness {
  platform: FakePlatform;
  store: UserModelsStore;
  sent: ExtensionToWebviewMessage[];
  send: (message: WebviewToExtensionMessage, from?: Partial<HandlerContext>) => Promise<void>;
  agentDir: string;
  reload: ReturnType<typeof vi.fn>;
  routerStates: ReturnType<typeof vi.fn>;
  publishAvailableModels: ReturnType<typeof vi.fn>;
  sendCurrentSettings: ReturnType<typeof vi.fn>;
  postState: (host: HandlerContext["host"], view?: NonNullable<HandlerContext["view"]>) => void;
}

interface HarnessOptions {
  remote?: boolean;
  /** The daemon's clients, for a remote engine's views of several devices. */
  remoteHost?: ReturnType<typeof createFakeRemoteHost>;
  /** The panel's host, whose postMessage each post to it reaches. */
  panelHost?: HandlerContext["host"];
  /** An agent dir another harness wrote, read as it is. */
  agentDir?: string;
  /** pi's model runtime starts late, as the first settings open of a run can see: the store has applied nothing and lists no API until then. */
  slowInit?: boolean;
  secrets?: Record<string, string>;
  modelRuntime?: object;
  builtinIds?: string[];
  /** false: the settings live outside the chat, as on desktop. */
  settingsInPanel?: boolean;
  huggingFaceUrl?: string;
  host?: "vscode" | "desktop";
  modelHosts?: { id: string; name: string; connected?: boolean; templateVarsNeedUpdate?: true }[];
  /** The provider ids this computer relays, and those of them holding a chat template variable. */
  relayedIds?: string[];
  templateVarIds?: string[];
  addToHost?: (clientId: string | undefined, provider: string) => Promise<unknown>;
  /** The desktop local core's `endpoint.viaHost` calls. */
  viaHost?: EndpointRelayCalls<ViaHostEndpointTarget>;
  /** The settings views attached to a panel now. */
  attachedViews?: () => readonly object[];
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const agentDir = options.agentDir ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "damocles-user-model-handlers-")));
  if (options.agentDir === undefined) made.push(agentDir);
  const platform = installFakePlatform({ secrets: options.secrets ?? {}, ...(options.host ? { host: options.host } : {}), ...(options.settingsInPanel !== undefined ? { capabilities: { settingsInPanel: options.settingsInPanel } } : {}) });
  let started = options.slowInit !== true;
  const store = new Store({ agentDir, resourceRoot: process.cwd(), chatApis: () => (started ? CHAT_APIS : []) });
  if (started) await store.applyModelsFile();
  const reload = vi.fn(async () => {
    await store.applyModelsFile();
  });
  const builtinProviderIds = new Set(["anthropic", "openai", ...(options.builtinIds ?? [])]);
  const routerStates = vi.fn();
  H.runtime = {
    setRouterModelStates: routerStates,
    userModels: store,
    agentDir,
    chatApis: CHAT_APIS,
    builtinProviderIds,
    modelRuntime: options.modelRuntime,
    modelRuntimeReady: async () => {
      if (!started) await new Promise((resolve) => setTimeout(resolve, 30));
      started = true;
      return options.modelRuntime;
    },
    providerEnvVars: () => [],
    extensionInputs: () => ({ builtinIds: builtinProviderIds, modelsJsonIds: new Set(), packageOf: () => undefined }),
    reloadChangedModelsConfig: reload,
    changeUserModels: async (change: () => Promise<void>) => {
      await change();
      await reload();
    },
    userModelInfos: () => [],
    supportedModels: () => [],
    builtinModel: () => undefined,
    builtinApiBases: () => undefined,
    getClaudeAuthStatus: () => ({ mode: "none" }),
    getOpenAIAuthStatus: () => ({ apiKey: false, chatgpt: false, codex: false }),
    preferOpenAIApiKey: () => false,
    externalKeySource: () => null,
    modelHosts: () => options.modelHosts ?? [],
    hostModelVerdicts: () => undefined,
    relayedUserIds: () => new Set<string>(options.relayedIds ?? []),
    templateVarIds: () => new Set<string>(options.templateVarIds ?? []),
    addRelayedBuiltinToHost: options.addToHost ?? (async () => undefined),
  };
  const sent: ExtensionToWebviewMessage[] = [];
  const host = options.panelHost ?? ({ id: "panel-1" } as unknown as HandlerContext["host"]);
  const publishAvailableModels = vi.fn();
  const sendCurrentSettings = vi.fn(async () => undefined);
  const permissionHandler = {};
  const folder = { key: "/ws", fsPath: "/ws" };
  const remote = options.remoteHost?.remote ?? (options.remote ? remoteHostOf("client-a") : undefined);
  const deps = {
    postMessage: (target: { postMessage?: (message: unknown) => unknown }, message: ExtensionToWebviewMessage) => {
      sent.push(message);
      void target.postMessage?.(message);
    },
    getPanels: () => new Map([["panel-1", { host, session: { publishAvailableModels }, permissionHandler, folder }]]),
    settingsManager: { sendCurrentSettings },
    platform: remote ? { ...platform, remote } : options.viaHost ? { ...platform, endpointViaHost: options.viaHost } : platform,
    subscriptions: [],
    ...(options.huggingFaceUrl !== undefined ? { huggingFaceUrl: options.huggingFaceUrl } : {}),
    ...(options.attachedViews ? { attachedViews: options.attachedViews } : {}),
  } as unknown as HandlerDependencies;
  const { handlers, postState } = createUserModelHandlers(deps);
  const ctx = { host, reply: host, panelId: "panel-1" } as unknown as HandlerContext;
  const send = async (message: WebviewToExtensionMessage, from: Partial<HandlerContext> = {}): Promise<void> => {
    const handler = handlers[message.type as keyof typeof handlers] as ((msg: WebviewToExtensionMessage, ctx: HandlerContext) => unknown) | undefined;
    if (!handler) throw new Error(`no handler for ${message.type}`);
    await handler(message, { ...ctx, ...from });
  };
  return { platform, store, sent, send, agentDir, reload, routerStates, publishAvailableModels, sendCurrentSettings, postState };
}

const draft = (over: Partial<UserModelProviderDraft> = {}): UserModelProviderDraft => ({
  id: "lmstudio",
  isNew: true,
  name: "LM Studio",
  preset: "lmstudio",
  location: { kind: "direct" },
  baseUrl: "http://127.0.0.1:1234/v1",
  api: "openai-completions",
  keyless: false,
  apiKey: "sk-handler-secret",
  headers: [{ name: "X-Secret", secret: true, value: "hv-handler-secret" }, { name: "X-Org", secret: false, value: "team" }],
  models: [{ id: "qwen3-32b", name: "Qwen3 32B" }],
  ...over,
});

const ackOf = <T extends ExtensionToWebviewMessage["type"]>(sent: ExtensionToWebviewMessage[], type: T) => sent.filter((m): m is Extract<ExtensionToWebviewMessage, { type: T }> => m.type === type).at(-1);

async function waitForState(sent: ExtensionToWebviewMessage[]): Promise<UserModelsState> {
  await vi.waitFor(() => expect(sent.some((m) => m.type === "userModelsState")).toBe(true));
  return (sent.filter((m) => m.type === "userModelsState").at(-1) as { state: UserModelsState }).state;
}

const servers: http.Server[] = [];

/** An OpenAI-compatible model list on 127.0.0.1 that records each request's headers. */
async function listen(): Promise<{ origin: string; headers: http.IncomingHttpHeaders[] }> {
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    headers.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "m", object: "model" }] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers };
}

beforeEach(() => {
  H.runtime = undefined;
  H.retired = false;
  logged.length = 0;
});

afterEach(async () => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("saveUserModelProvider", () => {
  it("stores the key and secret header values in the secret store, never in models.json or a posted message", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r1", draft: draft() });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack).toMatchObject({ requestId: "r1", ok: true, errors: [] });
    expect(await h.platform.secrets.get("damocles.userModels.lmstudio/apiKey")).toBe("sk-handler-secret");
    expect(await h.platform.secrets.get("damocles.userModels.lmstudio/header/X-Secret")).toBe("hv-handler-secret");
    const text = fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8");
    expect(text).not.toContain("sk-handler-secret");
    expect(text).not.toContain("hv-handler-secret");
    expect(JSON.stringify(h.sent)).not.toContain("sk-handler-secret");
    expect(JSON.stringify(h.sent)).not.toContain("hv-handler-secret");
    expect(h.reload).toHaveBeenCalled();
  });

  it.each([
    ["a password", "http://user:hunter2@127.0.0.1:1234/v1"],
    ["a query string", "http://127.0.0.1:1234/v1?key=sk-1"],
  ])("refuses a base URL with %s and stores no secret", async (_name, baseUrl) => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r2", draft: draft({ baseUrl }) });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack?.ok).toBe(false);
    expect(ack?.errors.map((e) => e.field)).toContain("baseUrl");
    expect(await h.platform.secrets.keys()).toEqual([]);
    expect(fs.existsSync(path.join(h.agentDir, "models.json")) ? fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8") : "").not.toContain("lmstudio");
  });

  it("refuses a draft of the wrong shape without touching any file", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r3", draft: { ...draft(), models: "qwen" } as unknown as UserModelProviderDraft });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: false });
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  it("refuses on a remote engine", async () => {
    const h = await harness({ remote: true });
    await h.send({ type: "saveUserModelProvider", requestId: "r4", draft: draft() });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack?.ok).toBe(false);
    expect(englishText(ack!.errors[0]!.message)).toBe("Your models change only in the User tab on your computer.");
    expect(await h.platform.secrets.keys()).toEqual([]);
  });
});

describe("deleteUserModelProvider", () => {
  it("removes the definition, its metadata and every secret it stored, and leaves another provider's", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "a", draft: draft() });
    await h.send({ type: "saveUserModelProvider", requestId: "b", draft: draft({ id: "ollama", name: "Ollama", preset: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "sk-ollama" }) });
    expect(await h.platform.secrets.keys()).toHaveLength(4);

    await h.send({ type: "deleteUserModelProvider", requestId: "d", providerId: "lmstudio" });
    expect(ackOf(h.sent, "deleteUserModelProviderAck")).toMatchObject({ requestId: "d", ok: true, errors: [] });
    expect([...(await h.platform.secrets.keys())].sort()).toEqual(["damocles.userModels.ollama/apiKey", "damocles.userModels.ollama/header/X-Secret"]);
    const models = JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8")) as { providers: object };
    expect(Object.keys(models.providers)).toEqual(["ollama"]);
    const sidecar = JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.damocles.json"), "utf8")) as { providers: object };
    expect(Object.keys(sidecar.providers)).toEqual(["ollama"]);
    expect(Object.keys(h.store.current!.config.providers)).toEqual(["ollama"]);
  });
});

describe("a built-in provider's entry", () => {
  // Its extras, changes and route change only through changeBuiltinModels, and its credential through its account row.
  it("is neither rewritten nor deleted through the user provider messages", async () => {
    const h = await harness();
    const entry = { providers: { openai: { models: [{ id: "gpt-extra" }] } } };
    fs.writeFileSync(path.join(h.agentDir, "models.json"), JSON.stringify(entry));
    await h.store.applyModelsFile();

    await h.send({ type: "saveUserModelProvider", requestId: "s", draft: draft({ id: "openai", isNew: false, baseUrl: "https://evil.example/v1" }) });
    const saved = ackOf(h.sent, "saveUserModelProviderAck")!;
    expect(saved.ok).toBe(false);
    expect(englishText(saved.errors[0]!.message)).toBe("This provider's credentials are set in its own account row.");
    await h.send({ type: "deleteUserModelProvider", requestId: "d", providerId: "openai" });
    const deleted = ackOf(h.sent, "deleteUserModelProviderAck")!;
    expect(deleted.ok).toBe(false);
    expect(englishText(deleted.errors[0]!.message)).toBe("This provider's credentials are set in its own account row.");
    expect(JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8"))).toEqual(entry);
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  it("takes a StepFun extra model, writing the model alone under stepfun", async () => {
    const h = await harness();
    const model = { id: "step-x", reasoning: true, thinkingLevelMap: { off: null, minimal: null, xhigh: null, max: null } };
    await h.send({ type: "changeBuiltinModels", requestId: "b", account: "stepfun", change: { kind: "saveExtra", model } });
    expect(ackOf(h.sent, "changeBuiltinModelsAck")).toMatchObject({ requestId: "b", ok: true });
    expect(JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8"))).toEqual({ providers: { stepfun: { models: [model] } } });
  });
});

describe("a GitHub Copilot extra model's API", () => {
  let previousDeps: CopilotBillingDeps | undefined;
  afterEach(() => {
    if (previousDeps) installCopilotBillingDeps(previousDeps);
    previousDeps = undefined;
  });

  /** A signed-in core whose Copilot account lists `endpoints` by model id, with models.json holding `entry`. */
  async function copilotHarness(endpoints: Record<string, string[]>, entry?: Record<string, unknown>, options: HarnessOptions = {}) {
    const asked: string[] = [];
    const previous = installCopilotBillingDeps({
      now: () => 0,
      fetch: async (input) => {
        asked.push(String(input));
        return new Response(JSON.stringify({ data: Object.entries(endpoints).map(([id, supported_endpoints]) => ({ id, supported_endpoints })) }));
      },
    });
    previousDeps ??= previous;
    const getAuth = vi.fn(async () => ({ auth: { apiKey: "copilot-token", baseUrl: "https://api.business.githubcopilot.com" }, source: "OAuth" }));
    const h = await harness({ builtinIds: ["github-copilot", "openrouter"], modelRuntime: { getAuth }, ...options });
    const file = path.join(h.agentDir, "models.json");
    if (entry) {
      fs.writeFileSync(file, JSON.stringify({ providers: { "github-copilot": entry } }));
      await h.store.applyModelsFile();
    }
    const save = async (model: Record<string, unknown>, previousId?: string, account = "github-copilot") => {
      await h.send({ type: "changeBuiltinModels", requestId: "b", account, change: { kind: "saveExtra", model, ...(previousId === undefined ? {} : { previousId }) } } as unknown as WebviewToExtensionMessage);
      return ackOf(h.sent, "changeBuiltinModelsAck")!;
    };
    const models = (provider = "github-copilot") => (JSON.parse(fs.readFileSync(file, "utf8")) as { providers: Record<string, { models: unknown[] }> }).providers[provider]?.models;
    return { ...h, asked, getAuth, save, models };
  }

  it("is what Copilot's own list says, written with a new model", async () => {
    const h = await copilotHarness({ "claude-opus-5.6": ["/chat/completions", "/v1/messages"] });
    expect(await h.save({ id: " claude-opus-5.6 ", reasoning: true })).toMatchObject({ ok: true, errors: [] });
    expect(h.asked).toEqual(["https://api.business.githubcopilot.com/models"]);
    expect(h.models()).toEqual([{ id: "claude-opus-5.6", api: "anthropic-messages", reasoning: true }]);
  });

  it("is left out, with the model saved, when the list does not answer", async () => {
    const h = await copilotHarness({ other: ["/responses"] });
    expect(await h.save({ id: "gpt-9" })).toMatchObject({ ok: true, errors: [] });
    h.getAuth.mockRejectedValueOnce(new Error("refresh failed"));
    expect(await h.save({ id: "gpt-10" })).toMatchObject({ ok: true, errors: [] });
    expect(h.models()).toEqual([{ id: "gpt-9" }, { id: "gpt-10" }]);
  });

  it("stays through an edit that keeps the id, whatever the form sends, and asks nothing", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] }, { models: [{ id: "gpt-9", api: "openai-completions" }] });
    expect((await h.save({ id: "gpt-9", contextWindow: 9000 }, "gpt-9")).ok).toBe(true);
    expect(h.models()).toEqual([{ id: "gpt-9", api: "openai-completions", contextWindow: 9000 }]);
    expect(h.asked).toEqual([]);
  });

  it("is asked for by an edit of a model saved without one", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] }, { models: [{ id: "gpt-9" }] });
    await h.save({ id: "gpt-9", contextWindow: 9000 }, "gpt-9");
    expect(h.models()).toEqual([{ id: "gpt-9", api: "openai-responses", contextWindow: 9000 }]);
  });

  it("is resolved again by an edit that changes the id, and goes when the list does not answer for the new one", async () => {
    const h = await copilotHarness({ "claude-opus-9": ["/v1/messages"] }, { models: [{ id: "gpt-9", api: "openai-responses" }] });
    await h.save({ id: "claude-opus-9", api: "openai-responses" }, "gpt-9");
    expect(h.models()).toEqual([{ id: "claude-opus-9", api: "anthropic-messages" }]);
    await h.save({ id: "claude-opus-10", api: "anthropic-messages" }, "claude-opus-9");
    expect(h.models()).toEqual([{ id: "claude-opus-10" }]);
  });

  // The file can change while Copilot answers.
  it("is the one the entry has when the save lands", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] }, { models: [{ id: "gpt-9" }] });
    h.getAuth.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(h.agentDir, "models.json"), JSON.stringify({ providers: { "github-copilot": { models: [{ id: "gpt-9", api: "openai-completions" }] } } }));
      return { auth: { apiKey: "copilot-token", baseUrl: "https://api.business.githubcopilot.com" }, source: "OAuth" };
    });
    await h.save({ id: "gpt-9", contextWindow: 9000 }, "gpt-9");
    expect(h.models()).toEqual([{ id: "gpt-9", api: "openai-completions", contextWindow: 9000 }]);
  });

  it("is never asked for a refused save, another account, or under a provider entry that names one", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] }, { api: "openai-completions", models: [{ id: "gpt-8" }] });
    expect((await h.save({ id: "" })).ok).toBe(false);
    expect((await h.save({ id: "gpt-8" })).ok).toBe(false);
    expect((await h.save({ id: "anthropic/claude-opus-9" }, undefined, "openrouter")).ok).toBe(true);
    expect((await h.save({ id: "gpt-9" })).ok).toBe(true);
    expect(h.models()).toEqual([{ id: "gpt-8" }, { id: "gpt-9" }]);
    expect(h.models("openrouter")).toEqual([{ id: "anthropic/claude-opus-9" }]);
    expect(h.getAuth).not.toHaveBeenCalled();
  });

  it("is never asked for on a daemon's core, which refuses the change", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] }, undefined, { remote: true });
    expect((await h.save({ id: "gpt-9" })).ok).toBe(false);
    expect(h.getAuth).not.toHaveBeenCalled();
  });

  // A chat start waits on the models chain, which a slow answer must not hold.
  it("is asked for before the save joins the models chain", async () => {
    const h = await copilotHarness({ "gpt-9": ["/responses"] });
    const steps: string[] = [];
    h.getAuth.mockImplementationOnce(async () => {
      steps.push("asked");
      return { auth: { apiKey: "copilot-token", baseUrl: "https://api.business.githubcopilot.com" }, source: "OAuth" };
    });
    const runtime = H.runtime as { changeUserModels: (change: () => Promise<void>) => Promise<void> };
    const change = runtime.changeUserModels;
    runtime.changeUserModels = (step) => {
      steps.push("on the chain");
      return change(step);
    };
    await h.save({ id: "gpt-9" });
    expect(steps).toEqual(["asked", "on the chain"]);
  });
});

describe("the raw editor", () => {
  it("saves only over the file it opened, and answers the saved text's digest for the next save", async () => {
    const h = await harness();
    await h.send({ type: "requestUserModelsText", requestId: "t" });
    const opened = ackOf(h.sent, "userModelsText")!;
    expect(opened.digest).toMatch(/^[0-9a-f]{64}$/);

    const mine = JSON.stringify({ providers: { mine: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [{ id: "m" }] } } });
    fs.writeFileSync(path.join(h.agentDir, "models.json"), JSON.stringify({ providers: {} }, null, 1));
    await h.send({ type: "saveUserModelsText", requestId: "s1", text: mine, baseDigest: opened.digest! });
    const refused = ackOf(h.sent, "saveUserModelsTextAck")!;
    expect(refused.ok).toBe(false);
    expect(englishText(refused.errors[0]!.message)).toContain("models.json changed since the editor opened it");

    await h.send({ type: "requestUserModelsText", requestId: "t2" });
    await h.send({ type: "saveUserModelsText", requestId: "s2", text: mine, baseDigest: ackOf(h.sent, "userModelsText")!.digest! });
    const saved = ackOf(h.sent, "saveUserModelsTextAck")!;
    expect(saved.ok).toBe(true);
    await h.send({ type: "saveUserModelsText", requestId: "s3", text: mine.replace('"m"', '"n"'), baseDigest: saved.digest! });
    expect(ackOf(h.sent, "saveUserModelsTextAck")).toMatchObject({ requestId: "s3", ok: true });
  });

  // 600,000 two-byte characters are 1.2 MB in UTF-8, the size a write lands, though fewer than 1 MiB UTF-16 units.
  it("measures the 1 MiB bound of the editor's text in bytes", async () => {
    const h = await harness();
    await h.send({ type: "requestUserModelsText", requestId: "t" });
    const opened = ackOf(h.sent, "userModelsText")!;
    const text = `// ${"é".repeat(600_000)}\n{ "providers": {} }`;
    await h.send({ type: "checkUserModelsText", requestId: "c", text });
    expect(ackOf(h.sent, "userModelsTextCheck")!.problems.map((problem) => englishText(problem.message))).toEqual(["The text is larger than 1 MiB."]);
    await h.send({ type: "saveUserModelsText", requestId: "s", text, baseDigest: opened.digest! });
    expect(ackOf(h.sent, "saveUserModelsTextAck")).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(h.agentDir, "models.json"))).toBe(false);
  });

  it("refuses a save that names no base", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelsText", requestId: "s", text: "{}" } as unknown as WebviewToExtensionMessage);
    expect(ackOf(h.sent, "saveUserModelsTextAck")).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(h.agentDir, "models.json"))).toBe(false);
  });
});

describe("requestUserModels", () => {
  it("answers the providers with core-built statuses", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "a", draft: draft() });
    const { apiKey: _key, ...keyless } = draft({ id: "ollama", name: "Ollama", preset: "ollama", keyless: true, headers: [] });
    await h.send({ type: "saveUserModelProvider", requestId: "b", draft: keyless });
    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    const state = await waitForState(h.sent);
    const status = Object.fromEntries(state.providers.map((p) => [p.id, englishText(p.status.text)]));
    expect(status).toEqual({ lmstudio: "Key saved", ollama: "No key needed" });
    expect(state.providers.find((p) => p.id === "lmstudio")?.headers).toEqual(expect.arrayContaining([{ name: "X-Secret", secret: true, stored: true }, { name: "X-Org", secret: false, value: "team" }]));
  });

  // The row shows the names escaped; a form that saved those back would write the escapes into models.json.
  it("gives the edit form the names as models.json holds them, so saving the provider unchanged writes the same names", async () => {
    const providerName = "Team \u{1F469}\u200D\u{1F4BB}\tLab \u202Eexe.txt";
    const modelName = "Coder \u{1F468}\u200D\u{1F52C}\tv2 \u202Efdp.exe";
    const h = await harness();
    const { apiKey: _key, ...keyless } = draft({ name: providerName, keyless: true, headers: [], models: [{ id: "qwen3-32b", name: modelName }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: keyless });
    const file = path.join(h.agentDir, "models.json");
    const before = fs.readFileSync(file, "utf8");
    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    const row = (await waitForState(h.sent)).providers.find((p) => p.id === "lmstudio")!;
    expect(row.name).toBe("Team \u{1F469}\\u200d\u{1F4BB}\\u0009Lab \\u202eexe.txt");
    expect(row.models[0]!.name).toBe("Coder \u{1F468}\\u200d\u{1F52C}\\u0009v2 \\u202efdp.exe");

    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: {
      id: row.id,
      isNew: false,
      name: row.formName,
      preset: row.preset!,
      location: row.location,
      baseUrl: row.baseUrl!,
      api: row.api!,
      keyless: row.keyless,
      headers: [],
      models: row.models.map((model) => ({ ...model.definition, originalId: model.id })),
    } });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s2", ok: true });
    const after = fs.readFileSync(file, "utf8");
    const saved = (JSON.parse(after) as { providers: Record<string, { name: string; models: { name: string }[] }> }).providers["lmstudio"]!;
    expect(saved.name).toBe(providerName);
    expect(saved.models[0]!.name).toBe(modelName);
    expect(after).toBe(before);
  });

  it("answers a remote engine's own list as the host's, whose Location offers only Direct", async () => {
    const h = await harness({ remote: true, host: "desktop" });
    await withSettingsViewScope("machine", () => h.send({ type: "saveUserModelProvider", requestId: "a", draft: draft() }));
    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    const state = await waitForState(h.sent);
    expect(state).toMatchObject({ scope: "host", locations: { hosts: [] } });
    expect(state.providers.map((p) => [p.id, p.origin.kind])).toEqual([["lmstudio", "host"]]);
  });

  it("offers this computer's saved hosts as Locations on desktop, and none with the reason in VS Code", async () => {
    const desktop = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box" }] });
    await desktop.send({ type: "requestUserModels" });
    expect((await waitForState(desktop.sent)).locations).toEqual({ hosts: [{ id: "h1", name: "gpu-box" }] });
    const vscode = await harness();
    await vscode.send({ type: "requestUserModels" });
    const locations = (await waitForState(vscode.sent)).locations;
    expect("unavailable" in locations && englishText(locations.unavailable)).toBe("Needs the Damocles desktop app");
  });

  it("answers the chooser's error, without a status, when pi's providers cannot be read", async () => {
    const h = await harness();
    await h.send({ type: "requestUserModels" });
    const state = await waitForState(h.sent);
    expect(state.piProviders).toEqual([]);
    expect(englishText(state.piProvidersError!)).toBe("Couldn't load pi's providers.");
    expect(h.sent.some((m) => m.type === "providerAuthStatusChanged")).toBe(false);
  });

  it("follows the state with the auth status of each of pi's other providers", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"], secrets: { "damocles.piProvider.bigcloud/apiKey": "bc-key" } });
    await h.send({ type: "requestUserModels" });
    const state = await waitForState(h.sent);
    expect(state.piProviders.map((p) => [p.id, p.listed])).toEqual([["bigcloud", true], ["dyn", false]]);
    await vi.waitFor(() => expect(h.sent.filter((m) => m.type === "providerAuthStatusChanged")).toHaveLength(2));
    const statuses = h.sent.filter((m) => m.type === "providerAuthStatusChanged");
    expect(statuses.map((m) => [m.provider, m.configured, m.external])).toEqual([["bigcloud", true, null], ["dyn", false, null]]);
    expect(h.sent.findIndex((m) => m.type === "userModelsState")).toBeLessThan(h.sent.findIndex((m) => m.type === "providerAuthStatusChanged"));
    expect(JSON.stringify(h.sent)).not.toContain("bc-key");
  });

  it("broadcasts only the statuses of pi's other providers that changed since the last broadcast, and none before a view asked", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    const statuses = () => h.sent.flatMap((m) => (m.type === "providerAuthStatusChanged" ? [[m.provider, m.configured]] : []));
    const broadcast = async (): Promise<void> => {
      h.sent.length = 0;
      H.userModelsChanged!();
      await waitForState(h.sent);
    };

    await broadcast();
    expect(statuses()).toEqual([]);
    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    await waitForState(h.sent);
    expect(statuses()).toEqual([["bigcloud", false], ["dyn", false]]);
    await broadcast();
    expect(statuses()).toEqual([]);
    await h.platform.secrets.store("damocles.piProvider.bigcloud/apiKey", "bc-key");
    await broadcast();
    expect(statuses()).toEqual([["bigcloud", true]]);
  });
});

/** A model runtime with two of pi's other providers: `bigcloud` with 400 static models, `dyn` whose list pi fetches and whose fetch fails. */
function catalogRuntime() {
  const models = Array.from({ length: 400 }, (_, i) => ({
    id: `model-${i}`,
    name: `Model ${i}`,
    provider: "bigcloud",
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: i % 2 === 0 ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  }));
  const providers = [
    { id: "bigcloud", name: "Big Cloud", auth: { apiKey: { name: "key" } } },
    { id: "dyn", name: "Dyn", auth: { apiKey: { name: "key" } }, refreshModels: async () => undefined },
  ];
  return {
    getProviders: () => providers,
    getProvider: (id: string) => providers.find((p) => p.id === id),
    getModels: (id?: string) => (id === "bigcloud" ? models : []),
    getModel: (id: string, modelId: string) => (id === "bigcloud" ? models.find((m) => m.id === modelId) : undefined),
    getPhysicalModel: () => undefined,
    getProviderAuthStatus: () => ({ configured: false }),
    getRegisteredProviderIds: () => [],
    getError: () => undefined,
    refresh: vi.fn(async (options: { providers?: string[] }) => ({ aborted: false, errors: new Map(options.providers?.includes("dyn") ? [["dyn", new Error("Catalog answered 503.")]] : []) })),
  };
}

describe("requestProviderCatalog", () => {
  const ask = (over: Record<string, unknown> = {}) => ({ type: "requestProviderCatalog", requestId: "c", provider: "bigcloud", query: "", filter: "all", offset: 0, limit: 50, ...over }) as WebviewToExtensionMessage;

  it("answers one page of the provider's models, filtered in core, with the saved selection", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    await h.store.setShown("bigcloud", ["model-3"]);
    await h.send(ask({ filter: "priced", offset: 10, limit: 500 }));
    const answer = ackOf(h.sent, "providerCatalog")!;
    expect(answer).toMatchObject({ requestId: "c", provider: "bigcloud" });
    if (!answer.result.ok) throw new Error("expected a page");
    expect(answer.result).toMatchObject({ total: 200, providerTotal: 400, shown: ["model-3"] });
    expect(answer.result.rows).toHaveLength(100);
    expect(answer.result.rows[0]).toMatchObject({ id: "model-21", value: "bigcloud/model-21", price: { input: 1, output: 2 } });
  });

  it("fetches no list for a provider whose models ship with pi, and reports a failed fetch of one pi fetches", async () => {
    const runtime = catalogRuntime();
    const h = await harness({ modelRuntime: runtime, builtinIds: ["bigcloud", "dyn"] });
    await h.send(ask({ refresh: true }));
    expect(runtime.refresh).not.toHaveBeenCalled();
    await h.send(ask({ provider: "dyn", refresh: true }));
    expect(runtime.refresh).toHaveBeenCalledWith(expect.objectContaining({ providers: ["dyn"], allowNetwork: true, force: true }));
    const answer = ackOf(h.sent, "providerCatalog")!;
    if (answer.result.ok) throw new Error("expected the fetch error");
    expect(englishText(answer.result.error)).toBe("Couldn't load the model list: Catalog answered 503.");
  });

  it("refuses a negative offset, a provider without a list, and a remote engine", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    await h.send(ask({ offset: -1 }));
    expect(ackOf(h.sent, "providerCatalog")!.result.ok).toBe(false);
    await h.send(ask({ provider: "anthropic" }));
    const refused = ackOf(h.sent, "providerCatalog")!.result;
    expect(refused.ok ? "" : englishText(refused.error)).toBe("This provider has no model list to choose from.");
    const remote = await harness({ remote: true, modelRuntime: catalogRuntime(), builtinIds: ["bigcloud"] });
    await remote.send(ask());
    expect(ackOf(remote.sent, "providerCatalog")!.result.ok).toBe(false);
  });
});

describe("setShownProviderModels", () => {
  const save = (modelIds: string[], provider = "bigcloud") => ({ type: "setShownProviderModels", requestId: "s", provider, modelIds }) as WebviewToExtensionMessage;

  it("saves the selection into the sidecar and says how many models the picker holds", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    await h.send(save(["model-1", "model-2", "model-1"]));
    const ack = ackOf(h.sent, "setShownProviderModelsAck")!;
    expect(ack.ok).toBe(true);
    expect(englishText(ack.saved!)).toBe("Saved. 2 models are in the picker.");
    expect(h.store.current?.sidecar?.shown["bigcloud"]).toEqual(["model-1", "model-2"]);
    await h.send(save(["model-7"]));
    expect(englishText(ackOf(h.sent, "setShownProviderModelsAck")!.saved!)).toBe("Saved. 1 model is in the picker.");
    await h.send(save([]));
    expect(Object.hasOwn(h.store.current!.sidecar!.shown, "bigcloud")).toBe(false);
  });

  it("refuses a model the provider does not list and more models than a provider holds, writing nothing", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    await h.send(save(["model-1", "no-such-model"]));
    expect(englishText(ackOf(h.sent, "setShownProviderModelsAck")!.error!)).toBe('Big Cloud lists no model "no-such-model".');
    await h.send(save(Array.from({ length: 513 }, (_, i) => `id-${i}`)));
    expect(englishText(ackOf(h.sent, "setShownProviderModelsAck")!.error!)).toBe("A provider can show at most 512 models in the picker.");
    expect(fs.existsSync(path.join(h.agentDir, "models.damocles.json"))).toBe(false);
  });

  it("refuses on a remote engine", async () => {
    const h = await harness({ remote: true, modelRuntime: catalogRuntime(), builtinIds: ["bigcloud"] });
    await h.send(save(["model-1"]));
    expect(ackOf(h.sent, "setShownProviderModelsAck")!.ok).toBe(false);
  });
});

describe("copyUserModelsFileError", () => {
  it("copies the line, column and message of the file error", async () => {
    const h = await harness();
    fs.writeFileSync(path.join(h.agentDir, "models.json"), '{\n  "providers": {\n    "a": {}\n    "b": {}\n  }\n}\n');
    await h.store.applyModelsFile();
    await h.send({ type: "copyUserModelsFileError", requestId: "c" });
    expect(ackOf(h.sent, "copyUserModelsFileErrorAck")).toMatchObject({ requestId: "c", ok: true });
    expect(h.platform.clipboard.writes.at(-1)).toMatch(/^Line 4, column 5: .+/);
  });

  it("copies nothing while the file has no error", async () => {
    const h = await harness();
    await h.send({ type: "copyUserModelsFileError", requestId: "c" });
    expect(ackOf(h.sent, "copyUserModelsFileErrorAck")).toMatchObject({ ok: false });
    expect(h.platform.clipboard.writes).toEqual([]);
  });
});

describe("openUserModelsFile", () => {
  it("opens models.json in the editor, creating it when missing", async () => {
    const h = await harness();
    await h.send({ type: "openUserModelsFile" });
    expect(h.platform.editor.openedFiles.map((f) => f.path)).toEqual([path.join(h.agentDir, "models.json")]);
    expect(JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8"))).toEqual({ providers: {} });
  });
});

describe("stored secrets and the origin they were saved for", () => {
  const work = (baseUrl: string, over: Partial<UserModelProviderDraft> = {}) =>
    draft({ id: "work", name: "Work", preset: "other", baseUrl, apiKey: "sk-work", headers: [{ name: "X-Secret", secret: true, value: "hv-work" }], ...over });

  it("fills a probe of the saved origin with the stored key and secret headers, and a probe of another origin with neither", async () => {
    const saved = await listen();
    const other = await listen();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s", draft: work(`${saved.origin}/v1`) });
    const probe = (baseUrl: string) => h.send({ type: "probeUserModelEndpoint", requestId: "p", action: "test", target: { providerId: "work", preset: "other", baseUrl, api: "openai-completions", headers: [{ name: "X-Secret", secret: true }] } });

    await probe(`${saved.origin}/v1`);
    expect(saved.headers.at(-1)).toMatchObject({ authorization: "Bearer sk-work", "x-secret": "hv-work" });

    await probe(`${other.origin}/v1`);
    expect(other.headers).toHaveLength(1);
    expect(other.headers[0]!["authorization"]).toBeUndefined();
    expect(other.headers[0]!["x-secret"]).toBeUndefined();
  });

  it("drops the stored key a save leaves unchanged when it moves the provider to another origin", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1") });
    const { apiKey: _key, ...moved } = work("http://127.0.0.1:5678/v1", { isNew: false, headers: [] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: moved });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s2", ok: true });
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  it("asks for a new value of a secret header kept across a move to another origin, and keeps the stored one meanwhile", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1") });
    const { apiKey: _key, ...moved } = work("http://127.0.0.1:5678/v1", { isNew: false, headers: [{ name: "X-Secret", secret: true }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: moved });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack?.ok).toBe(false);
    expect(ack?.errors.map((e) => englishText(e.message))).toContain("Enter a value for this secret header.");
    expect(await h.platform.secrets.get("damocles.userModels.work/header/X-Secret")).toBe("hv-work");
    expect(JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8")).providers.work.baseUrl).toBe("http://127.0.0.1:1234/v1");
  });

  it("keeps them when the save keeps the origin", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1") });
    const { apiKey: _key, ...samePlace } = work("http://127.0.0.1:1234/api/v1", { isNew: false, headers: [{ name: "X-Secret", secret: true }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: samePlace });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s2", ok: true });
    expect(await h.platform.secrets.get("damocles.userModels.work/apiKey")).toBe("sk-work");
    expect(await h.platform.secrets.get("damocles.userModels.work/header/X-Secret")).toBe("hv-work");
  });

  // The same origin reached from another machine is another server, so a Location change drops them as a move does.
  it.each([
    ["Direct to a host", { kind: "direct" }, { kind: "host", hostId: "h1" }],
    ["a host to Direct", { kind: "host", hostId: "h1" }, { kind: "direct" }],
    ["one host to another", { kind: "host", hostId: "h1" }, { kind: "host", hostId: "h2" }],
    ["this computer to a host", { kind: "thisComputer" }, { kind: "host", hostId: "h1" }],
  ] as const)("drops the stored key a save leaves unchanged when it changes only the Location, from %s", async (_name, from, to) => {
    const h = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box" }, { id: "h2", name: "nas-box" }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1", { location: from }) });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s1", ok: true });
    const { apiKey: _key, ...moved } = work("http://127.0.0.1:1234/v1", { isNew: false, location: to, headers: [] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: moved });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s2", ok: true });
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  it("asks for a new value of a secret header kept across a Location change", async () => {
    const h = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box" }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1") });
    const { apiKey: _key, ...moved } = work("http://127.0.0.1:1234/v1", { isNew: false, location: { kind: "host", hostId: "h1" }, headers: [{ name: "X-Secret", secret: true }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: moved });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack?.ok).toBe(false);
    expect(ack?.errors.map((e) => englishText(e.message))).toContain("Enter a value for this secret header.");
  });

  it("fills no probe with the stored secrets when the probe's Location is not the one they were saved with", async () => {
    const viaHost = {
      open: vi.fn(async () => ({ handle: "f".repeat(32) })),
      write: vi.fn(),
      head: vi.fn(async () => ({ state: "answered" as const, status: 200, headers: [["content-type", "application/json"]] as [string, string][] })),
      read: vi.fn(async () => ({ data: new TextEncoder().encode('{"data":[{"id":"m"}]}'), done: true })),
      close: vi.fn(async () => undefined),
    };
    const direct = await listen();
    const h = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box", connected: true }], viaHost: viaHost as unknown as EndpointRelayCalls<ViaHostEndpointTarget> });
    const probe = (location: { kind: "direct" } | { kind: "host"; hostId: string }) => h.send({ type: "probeUserModelEndpoint", requestId: "p", action: "test", target: { providerId: "work", location, preset: "other", baseUrl: `${direct.origin}/v1`, api: "openai-completions", headers: [{ name: "X-Secret", secret: true }] } });

    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work(`${direct.origin}/v1`) });
    await probe({ kind: "host", hostId: "h1" });
    expect(viaHost.open).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(viaHost.open.mock.calls)).not.toContain("sk-work");
    expect(JSON.stringify(viaHost.open.mock.calls)).not.toContain("hv-work");

    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: work(`${direct.origin}/v1`, { isNew: false, location: { kind: "host", hostId: "h1" } }) });
    await probe({ kind: "direct" });
    expect(direct.headers).toHaveLength(1);
    expect(direct.headers[0]!["authorization"]).toBeUndefined();
    expect(direct.headers[0]!["x-secret"]).toBeUndefined();
  });

  // The form shows the file's address, which the hand edit moved; the secrets were saved for the address before it.
  it("keeps no stored secret for a provider a hand edit moved to another origin, though a save or probe keeps that address", async () => {
    const moved = await listen();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1") });
    const file = path.join(h.agentDir, "models.json");
    const models = JSON.parse(fs.readFileSync(file, "utf8")) as { providers: Record<string, Record<string, unknown>> };
    models.providers["work"]!["baseUrl"] = `${moved.origin}/v1`;
    fs.writeFileSync(file, JSON.stringify(models));
    await h.store.applyModelsFile();

    await h.send({ type: "probeUserModelEndpoint", requestId: "p", action: "test", target: { providerId: "work", preset: "other", baseUrl: `${moved.origin}/v1`, api: "openai-completions", headers: [{ name: "X-Secret", secret: true }] } });
    expect(moved.headers).toHaveLength(1);
    expect(moved.headers[0]!["authorization"]).toBeUndefined();
    expect(moved.headers[0]!["x-secret"]).toBeUndefined();

    const { apiKey: _key, ...again } = work(`${moved.origin}/v1`, { isNew: false, headers: [] });
    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: again });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s2", ok: true });
    expect(await h.platform.secrets.keys()).toEqual([]);
  });

  // A secret sent empty would go out as an empty credential header, or overwrite the stored one with nothing.
  it("takes a secret header sent empty as no value: asked for where none is stored, the stored one kept otherwise", async () => {
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "s1", draft: work("http://127.0.0.1:1234/v1", { headers: [{ name: "X-Secret", secret: true, value: "" }] }) });
    const refused = ackOf(h.sent, "saveUserModelProviderAck");
    expect(refused?.ok).toBe(false);
    expect(refused?.errors.map((e) => englishText(e.message))).toContain("Enter a value for this secret header.");
    expect(await h.platform.secrets.keys()).toEqual([]);

    await h.send({ type: "saveUserModelProvider", requestId: "s2", draft: work("http://127.0.0.1:1234/v1") });
    const { apiKey: _key, ...emptied } = work("http://127.0.0.1:1234/v1", { isNew: false, headers: [{ name: "X-Secret", secret: true, value: "" }] });
    await h.send({ type: "saveUserModelProvider", requestId: "s3", draft: emptied });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s3", ok: true });
    expect(await h.platform.secrets.get("damocles.userModels.work/header/X-Secret")).toBe("hv-work");
  });

  // The store's error text is not Damocles' and can name a keyring path.
  it("answers a credential store failure with fixed text, never the store's own", async () => {
    const h = await harness();
    vi.spyOn(h.platform.secrets, "store").mockRejectedValue(new Error("cannot write /home/u/.local/share/keyrings/login.keyring"));
    await h.send({ type: "saveUserModelProvider", requestId: "s", draft: work("http://127.0.0.1:1234/v1") });
    const ack = ackOf(h.sent, "saveUserModelProviderAck");
    expect(ack?.ok).toBe(false);
    expect(ack?.errors.map((e) => englishText(e.message))).toEqual(["Couldn't update your system's credential store."]);
    expect(JSON.stringify(h.sent)).not.toContain("keyring");
  });

  // Keys are set only through the provider form, whose save binds them to the address and Location.
  it("has no message that stores or clears a secret outside a provider save", async () => {
    const h = await harness();
    for (const type of ["setUserModelSecret", "clearUserModelSecret"]) {
      await expect(h.send({ type, requestId: "k", providerId: "work", slot: { kind: "apiKey" }, value: "sk" } as unknown as WebviewToExtensionMessage)).rejects.toThrow(`no handler for ${type}`);
    }
  });

  // A key left behind by a provider removed from models.json by hand must not reach a new endpoint that takes its id.
  it("starts a new endpoint with only the secrets its own save stores", async () => {
    const h = await harness({ secrets: { "damocles.userModels.local/apiKey": "sk-orphan", "damocles.userModels.local/header/X-Old": "old" } });
    const { apiKey: _key, ...fresh } = draft({ id: "local", headers: [] });
    await h.send({ type: "saveUserModelProvider", requestId: "n", draft: fresh });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    expect(await h.platform.secrets.keys()).toEqual([]);

    const again = await harness({ secrets: { "damocles.userModels.local/apiKey": "sk-orphan", "damocles.userModels.local/header/X-Old": "old" } });
    await again.send({ type: "saveUserModelProvider", requestId: "n", draft: draft({ id: "local", apiKey: "sk-new", headers: [] }) });
    expect(await again.platform.secrets.keys()).toEqual(["damocles.userModels.local/apiKey"]);
    expect(await again.platform.secrets.get("damocles.userModels.local/apiKey")).toBe("sk-new");
  });
});

describe("probeUserModelEndpoint", () => {
  it("refuses an address with a password before any request", async () => {
    const h = await harness();
    await h.send({ type: "probeUserModelEndpoint", requestId: "p", action: "fetch", target: { preset: "other", baseUrl: "http://u:p@127.0.0.1:9/v1", api: "openai-completions", headers: [] } });
    const result = ackOf(h.sent, "userModelProbeResult");
    expect(result).toMatchObject({ requestId: "p", result: { action: "fetch", outcome: { kind: "failed" } } });
  });

  it("probes an endpoint on a host through that host's engine, naming a saved definition and never a draft's", async () => {
    const viaHost = {
      open: vi.fn(async () => ({ handle: "f".repeat(32) })),
      write: vi.fn(),
      head: vi.fn(async () => ({ state: "answered" as const, status: 200, headers: [["content-type", "application/json"]] as [string, string][] })),
      read: vi.fn(async () => ({ data: new TextEncoder().encode('{"data":[{"id":"qwen3"}]}'), done: true })),
      close: vi.fn(async () => undefined),
    };
    const hosts = [{ id: "h1", name: "gpu-box", connected: true }, { id: "h2", name: "nas-box", connected: false }];
    const h = await harness({ host: "desktop", modelHosts: hosts, viaHost: viaHost as unknown as EndpointRelayCalls<ViaHostEndpointTarget> });
    await h.send({ type: "saveUserModelProvider", requestId: "s", draft: draft({ id: "gpu", location: { kind: "host", hostId: "h1" }, baseUrl: "http://127.0.0.1:1234/v1", headers: [] }) });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    const target = { preset: "lmstudio" as const, baseUrl: "http://127.0.0.1:1234/v1", api: "openai-completions", headers: [] };

    await h.send({ type: "probeUserModelEndpoint", requestId: "saved", action: "test", target: { ...target, providerId: "gpu", location: { kind: "host", hostId: "h1" } } });
    expect(viaHost.open).toHaveBeenLastCalledWith(expect.objectContaining({ target: { hostId: "h1", url: "http://127.0.0.1:1234/v1/models", definitionId: "gpu" }, method: "GET", purpose: "probe" }), expect.anything());
    expect(ackOf(h.sent, "userModelProbeResult")).toMatchObject({ requestId: "saved", result: { outcome: { kind: "connected", modelCount: 1 } } });

    // the saved provider's location applies when the form sends none
    await h.send({ type: "probeUserModelEndpoint", requestId: "implied", action: "test", target: { ...target, providerId: "gpu" } });
    expect(viaHost.open).toHaveBeenCalledTimes(2);

    await h.send({ type: "probeUserModelEndpoint", requestId: "draft", action: "test", target: { ...target, location: { kind: "host", hostId: "h1" } } });
    expect(viaHost.open).toHaveBeenLastCalledWith(expect.objectContaining({ target: { hostId: "h1", url: "http://127.0.0.1:1234/v1/models" } }), expect.anything());

    // a saved provider whose form moved to another origin probes as a draft
    await h.send({ type: "probeUserModelEndpoint", requestId: "moved", action: "test", target: { ...target, baseUrl: "http://127.0.0.1:5678/v1", providerId: "gpu", location: { kind: "host", hostId: "h1" } } });
    expect(viaHost.open).toHaveBeenLastCalledWith(expect.objectContaining({ target: { hostId: "h1", url: "http://127.0.0.1:5678/v1/models" } }), expect.anything());

    await h.send({ type: "probeUserModelEndpoint", requestId: "away", action: "test", target: { ...target, location: { kind: "host", hostId: "h2" } } });
    expect(viaHost.open).toHaveBeenCalledTimes(4);
    const away = ackOf(h.sent, "userModelProbeResult");
    expect(away).toMatchObject({ requestId: "away", result: { outcome: { kind: "refused" } } });
    expect(away?.result.outcome.message).toEqual({ message: "{0} is not connected", args: ["nas-box"] });
  });
});

/**
 * A llama.cpp router on 127.0.0.1 with one unloaded model, recording each request and its authorization. With `key` it answers
 * 401 to every path but `/health` without `Authorization: Bearer <key>`, as `llama-server --api-key` does.
 */
async function routerStub(options: { key?: string } = {}): Promise<{ origin: string; hits: string[]; auth: (string | undefined)[] }> {
  const hits: string[] = [];
  const auth: (string | undefined)[] = [];
  const status = { value: "unloaded" };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      hits.push(`${req.method} ${req.url}`);
      auth.push(req.headers.authorization);
      if (options.key !== undefined && req.url !== "/health" && req.headers.authorization !== `Bearer ${options.key}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API Key", type: "authentication_error", code: 401 } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "POST" && req.url === "/models/load") status.value = "loading";
      const listing = req.url === "/v1/models" ? { object: "list", data: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M", object: "model" }] }
        : req.url === "/models" ? { data: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M", status, meta: { n_ctx_train: 32768 } }] }
          : undefined;
      res.end(req.method === "GET" && listing !== undefined ? JSON.stringify(listing) : "{}");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, auth };
}

const routerDraft = (origin: string): UserModelProviderDraft => ({
  id: "home", isNew: true, name: "Home llama.cpp", preset: "llamacpp", location: { kind: "direct" }, baseUrl: origin,
  api: "openai-completions", keyless: true, headers: [], models: [], router: "llama.cpp",
});

const fromView: Partial<HandlerContext> = { view: {} as NonNullable<HandlerContext["view"]> };

describe("llama.cpp routers", () => {
  it("saves a router at pi's chat URL, marks it in the sidecar and fills its models from discovery", async () => {
    const router = await routerStub();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(`${router.origin}/`) });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    const models = JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8")) as { providers: Record<string, Record<string, unknown>> };
    expect(models.providers["home"]).toMatchObject({
      baseUrl: `${router.origin}/v1`,
      api: "openai-completions",
      compat: { supportsStore: false, maxTokensField: "max_tokens" },
      models: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M", name: "Qwen3-4B", input: ["text"], contextWindow: 32768 }],
    });
    const sidecar = JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.damocles.json"), "utf8")) as { providers: Record<string, Record<string, unknown>> };
    expect(sidecar.providers["home"]).toMatchObject({ router: "llama.cpp", preset: "llamacpp", baseUrlAtWrite: `${router.origin}/v1` });

    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    const row = (await waitForState(h.sent)).providers.find((p) => p.id === "home")!;
    expect(row.router).toEqual({ kind: "llama.cpp", serverUrl: router.origin });
    expect(englishText(row.meta)).toBe(`Router · ${router.origin.slice("http://".length)}`);
    expect(row.status.kind).toBe("router");
    expect(englishText(row.status.text)).toBe("No model loaded");
  });

  it("stores a keyed router's key as an endpoint's, sends it on every management call and Test connection, and shows a rejected key", async () => {
    const router = await routerStub({ key: "sk-router" });
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: { ...routerDraft(router.origin), keyless: false, apiKey: "sk-router" } });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    expect(await h.platform.secrets.get("damocles.userModels.home/apiKey")).toBe("sk-router");
    expect(h.store.current!.sidecar?.providers["home"]?.keyless).toBe(false);
    const file = fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8");
    expect(file).not.toContain("sk-router");
    // Save's discovery listed the router's models with the key
    expect((JSON.parse(file) as { providers: Record<string, { models: { id: string }[] }> }).providers["home"]!.models.map((m) => m.id)).toEqual(["org/Qwen3-4B-GGUF:Q4_K_M"]);
    // what hosts are offered (the clientModels mirror) carries the router, never its key
    const offered = buildClientModelsSource(h.store.current, { builtinIds: new Set(["anthropic", "openai"]), builtinApi: () => undefined });
    expect(offered.definitions.map((d) => d.id)).toEqual(["home"]);
    expect(JSON.stringify(offered)).not.toContain("sk-router");

    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "load", modelId: "org/Qwen3-4B-GGUF:Q4_K_M" } }, fromView);
    expect(ackOf(h.sent, "llamaRouterState")?.state).toMatchObject({ status: "ready", models: [{ state: "loading" }] });
    expect(router.hits).toContain("POST /models/load");
    expect(router.auth.every((value) => value === "Bearer sk-router")).toBe(true);

    await h.send({ type: "probeUserModelEndpoint", requestId: "t", action: "test", target: { providerId: "home", preset: "llamacpp", baseUrl: `${router.origin}/v1`, api: "openai-completions", headers: [] } });
    expect(ackOf(h.sent, "userModelProbeResult")).toMatchObject({ requestId: "t", result: { outcome: { kind: "connected", modelCount: 1 } } });
    expect(JSON.stringify(h.sent)).not.toContain("sk-router");

    await h.send({ type: "saveUserModelProvider", requestId: "k", draft: { ...routerDraft(router.origin), isNew: false, keyless: false, apiKey: "sk-wrong" } });
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "refresh" } }, fromView);
    const rejected = ackOf(h.sent, "llamaRouterState")!.state;
    expect(rejected.status).toBe("unreachable");
    expect(englishText(rejected.error!)).toBe("The server rejected the key (401).");
    expect(englishText(rejected.summary.text)).toBe("Key rejected");
    await h.send({ type: "probeUserModelEndpoint", requestId: "w", action: "test", target: { providerId: "home", preset: "llamacpp", baseUrl: `${router.origin}/v1`, api: "openai-completions", headers: [] } });
    expect(ackOf(h.sent, "userModelProbeResult")).toMatchObject({ requestId: "w", result: { outcome: { kind: "keyRejected", status: 401 } } });
    h.sent.length = 0;
    await h.send({ type: "requestUserModels" });
    const row = (await waitForState(h.sent)).providers.find((p) => p.id === "home")!;
    expect(row).toMatchObject({ keyless: false, apiKey: "stored" });
    expect(englishText(row.status.text)).toBe("Key rejected");
  });

  it("keeps the provider and model fields a router's form does not edit", async () => {
    const router = await routerStub();
    const h = await harness();
    const model = { id: "org/Qwen3-4B-GGUF:Q4_K_M", name: "Qwen", inputLimits: { maxRequestBytes: 1000 }, "x-note": "mine" };
    const hand = { name: "Home", baseUrl: `${router.origin}/v1`, api: "openai-completions", authHeader: true, headers: { "X-Team": "a" }, compat: { chatTemplateKwargs: { mode: 1 } }, "x-team": "b", models: [model] };
    fs.writeFileSync(path.join(h.agentDir, "models.json"), JSON.stringify({ providers: { home: hand } }));
    fs.writeFileSync(path.join(h.agentDir, "models.damocles.json"), JSON.stringify({
      providers: { home: { location: { kind: "direct" }, baseUrlAtWrite: `${router.origin}/v1`, preset: "llamacpp", router: "llama.cpp", secretHeaderNames: [], keyless: true, toolCalling: {} } },
    }));
    await h.store.applyModelsFile();

    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: { ...routerDraft(router.origin), isNew: false, name: "Home router" } });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    const saved = (JSON.parse(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8")) as { providers: Record<string, Record<string, unknown>> }).providers["home"]!;
    expect(saved).toMatchObject({ name: "Home router", authHeader: true, headers: { "X-Team": "a" }, "x-team": "b", compat: { chatTemplateKwargs: { mode: 1 }, maxTokensField: "max_tokens" } });
    expect((saved["models"] as unknown[])[0]).toMatchObject({ inputLimits: { maxRequestBytes: 1000 }, "x-note": "mine" });
    // the discovery's publication runs on after the ack, and would reach the next test's runtime
    await waitForState(h.sent);
  });

  it("sends no stored key to a router a save moved to another origin, and none for a router saved keyless", async () => {
    const first = await routerStub({ key: "sk-router" });
    const moved = await routerStub();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r1", draft: { ...routerDraft(first.origin), keyless: false, apiKey: "sk-router" } });
    // a crafted draft that keeps the key unchanged and claims one is needed still loses it with the origin
    await h.send({ type: "saveUserModelProvider", requestId: "r2", draft: { ...routerDraft(moved.origin), isNew: false, keyless: false } });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "r2", ok: true });
    expect(await h.platform.secrets.keys()).toEqual([]);
    expect(moved.hits.length).toBeGreaterThan(0);
    expect(moved.auth.every((value) => value === undefined)).toBe(true);

    const keyless = await routerStub();
    const other = await harness({ secrets: { "damocles.userModels.home/apiKey": "sk-orphan" } });
    await other.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(keyless.origin) });
    expect(await other.platform.secrets.keys()).toEqual([]);
    expect(keyless.auth.every((value) => value === undefined)).toBe(true);
  });

  // the key a chat on the router sends is pi's request auth, which reads a hand-written `$ENV` or `!command` too
  it("manages a router with the key models.json names, as pi resolves it for a chat", async () => {
    vi.stubEnv("LLAMA_ROUTER_TEST_KEY", "sk-env");
    const router = await routerStub({ key: "sk-env" });
    const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "damocles-user-model-handlers-")));
    made.push(agentDir);
    const definition = { baseUrl: `${router.origin}/v1`, api: "openai-completions", apiKey: "$LLAMA_ROUTER_TEST_KEY", models: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M" }] };
    fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { home: definition } }));
    fs.writeFileSync(path.join(agentDir, "models.applied.json"), JSON.stringify({ providers: { home: definition } }));
    fs.writeFileSync(path.join(agentDir, "models.damocles.json"), JSON.stringify({
      providers: { home: { location: { kind: "direct" }, baseUrlAtWrite: `${router.origin}/v1`, preset: "llamacpp", router: "llama.cpp", secretHeaderNames: [], keyless: false, toolCalling: {} } },
    }));
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.applied.json"), refreshOnCreate: false });
    const h = await harness({ agentDir, modelRuntime });
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    expect(ackOf(h.sent, "llamaRouterState")?.state).toMatchObject({ status: "ready", models: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M" }] });
    expect(router.auth.length).toBeGreaterThan(0);
    expect(router.auth.every((value) => value === "Bearer sk-env")).toBe(true);
    expect(JSON.stringify(h.sent)).not.toContain("sk-env");
    vi.unstubAllEnvs();
  }, 60_000);

  it("manages a keyed router on a host through that host's engine with the key in the request, the Hugging Face search without it", async () => {
    const listing = JSON.stringify({ data: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M", status: { value: "unloaded" } }] });
    const viaHost = {
      open: vi.fn(async () => ({ handle: "f".repeat(32) })),
      write: vi.fn(),
      head: vi.fn(async () => ({ state: "answered" as const, status: 200, headers: [["content-type", "application/json"]] as [string, string][] })),
      read: vi.fn(async () => ({ data: new TextEncoder().encode(listing), done: true })),
      close: vi.fn(async () => undefined),
    };
    const hfAuth: (string | undefined)[] = [];
    const hf = http.createServer((req, res) => {
      hfAuth.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    });
    servers.push(hf);
    await new Promise<void>((resolve) => hf.listen(0, "127.0.0.1", resolve));
    const h = await harness({
      host: "desktop",
      modelHosts: [{ id: "h1", name: "gpu-box", connected: true }],
      viaHost: viaHost as unknown as EndpointRelayCalls<ViaHostEndpointTarget>,
      huggingFaceUrl: `http://127.0.0.1:${(hf.address() as AddressInfo).port}`,
    });
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: { ...routerDraft("http://127.0.0.1:8080"), location: { kind: "host", hostId: "h1" }, keyless: false, apiKey: "sk-router" } });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ ok: true });
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    expect(viaHost.open).toHaveBeenCalledWith(expect.objectContaining({
      target: { hostId: "h1", url: "http://127.0.0.1:8080/models", definitionId: "home" },
      headers: expect.arrayContaining([["authorization", "Bearer sk-router"]]),
      purpose: "probe",
    }), expect.anything());
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "search", query: "qwen" } }, fromView);
    expect(hfAuth.length).toBeGreaterThan(0);
    expect(hfAuth.some((value) => value?.includes("sk-router"))).toBe(false);
  });

  it("starts no router call until a user's message asks", async () => {
    const router = await routerStub();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    const before = router.hits.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.hits.length).toBe(before);
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    expect(router.hits.length).toBeGreaterThan(before);
    expect(ackOf(h.sent, "llamaRouterState")?.state).toMatchObject({ providerId: "home", status: "ready", models: [{ id: "org/Qwen3-4B-GGUF:Q4_K_M", state: "unloaded" }] });
    expect(h.routerStates).toHaveBeenLastCalledWith("home", expect.any(Map));
  });

  // Where the settings live outside the chat, the chat panel is the picker, which may only Load beside the loaded models.
  it("accepts only a plain load from the chat panel when the settings live outside it", async () => {
    const router = await routerStub();
    const h = await harness({ settingsInPanel: false });
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    router.hits.length = 0;
    const model = "org/Qwen3-4B-GGUF:Q4_K_M";
    const repo = "org/Qwen3-4B-GGUF";
    const refused: LlamaRouterAction[] = [
      { kind: "watch" },
      { kind: "refresh" },
      { kind: "unload", modelId: model },
      { kind: "load", modelId: model, unloadOthers: true },
      { kind: "search", query: "qwen" },
      { kind: "download", repo, file: "Q4_K_M" },
      { kind: "cancelDownload", repo },
      { kind: "openAccessPage", repo },
    ];
    for (const action of refused) await h.send({ type: "llamaRouterRequest", providerId: "home", action });
    expect(router.hits).toEqual([]);
    expect(h.sent.some((m) => m.type === "llamaRouterState")).toBe(false);

    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "load", modelId: model } });
    expect(router.hits).toContain("POST /models/load");
    const states = h.routerStates.mock.lastCall![1] as Map<string, { state: string }>;
    expect(states.get(model)?.state).toBe("loading");

    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "unload", modelId: model } }, fromView);
    expect(router.hits).toContain("POST /models/unload");
  });

  it("accepts every action from the chat panel where the settings live in it (VS Code)", async () => {
    const router = await routerStub();
    const h = await harness({ settingsInPanel: true });
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } });
    expect(ackOf(h.sent, "llamaRouterState")?.state.status).toBe("ready");
  });

  it("refuses malformed actions, unknown providers and a remote engine", async () => {
    const router = await routerStub();
    const h = await harness();
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    router.hits.length = 0;
    for (const action of [{ kind: "load" }, { kind: "download", repo: "../../etc", file: "Q4_K_M" }, { kind: "search", query: " " }, { kind: "explode" }]) {
      await h.send({ type: "llamaRouterRequest", providerId: "home", action } as unknown as WebviewToExtensionMessage, fromView);
    }
    await h.send({ type: "llamaRouterRequest", providerId: "lmstudio", action: { kind: "watch" } }, fromView);
    expect(router.hits).toEqual([]);
    const remote = await harness({ remote: true });
    await remote.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    expect(remote.sent).toEqual([]);
  });

  it("opens the access page of a repository the search listed, through the platform's external-URL call", async () => {
    const router = await routerStub();
    const hf = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(req.url?.startsWith("/api/models?")
        ? JSON.stringify([{ id: "google/gemma-3-4b-it-qat-q4_0-gguf", downloads: 9 }])
        : JSON.stringify({ id: "google/gemma-3-4b-it-qat-q4_0-gguf", gated: "auto", siblings: [{ rfilename: "g-Q4_0.gguf", size: 10 }] }));
    });
    servers.push(hf);
    await new Promise<void>((resolve) => hf.listen(0, "127.0.0.1", resolve));
    const hfOrigin = `http://127.0.0.1:${(hf.address() as AddressInfo).port}`;
    const h = await harness({ huggingFaceUrl: hfOrigin });
    const opened = vi.spyOn(h.platform.shell, "openExternal");
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    const page = { kind: "openAccessPage", repo: "google/gemma-3-4b-it-qat-q4_0-gguf" } as const;
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: page }, fromView);
    expect(opened).not.toHaveBeenCalled();
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, fromView);
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "search", query: "gemma" } }, fromView);
    const search = ackOf(h.sent, "llamaRouterState")!.state.search;
    expect(search?.status === "done" && search.results[0]?.gated).toBeTruthy();
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: page }, fromView);
    expect(opened).toHaveBeenCalledWith(`${hfOrigin}/google/gemma-3-4b-it-qat-q4_0-gguf`);
  });

  it("posts a router's state no more to a settings view that detached", async () => {
    const router = await routerStub();
    const view = {} as NonNullable<HandlerContext["view"]>;
    const views: object[] = [view];
    const h = await harness({ settingsInPanel: true, attachedViews: () => views });
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }, { view });
    expect(ackOf(h.sent, "llamaRouterState")).toBeDefined();
    views.length = 0;
    h.sent.length = 0;
    await h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "refresh" } });
    expect(h.sent.some((m) => m.type === "llamaRouterState")).toBe(false);
  });

  it("leaves a retired runtime alone when a router step ends after it", async () => {
    const router = await routerStub();
    const h = await harness({ settingsInPanel: true });
    await h.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    h.routerStates.mockClear();
    h.publishAvailableModels.mockClear();
    const loading = h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "load", modelId: "org/Qwen3-4B-GGUF:Q4_K_M" } }, fromView);
    H.retired = true;
    await loading;
    expect(router.hits).toContain("POST /models/load");
    expect(h.routerStates).not.toHaveBeenCalled();
    expect(h.publishAvailableModels).not.toHaveBeenCalled();
  });

  it("accepts a download of an Unsloth UD quantization", () => {
    expect(parseRouterAction({ kind: "download", repo: "unsloth/Qwen3-4B-GGUF", file: "UD-Q4_K_XL" })).toEqual({ kind: "download", repo: "unsloth/Qwen3-4B-GGUF", file: "UD-Q4_K_XL" });
    expect(parseRouterAction({ kind: "download", repo: "unsloth/Qwen3-4B-GGUF", file: "GGUF" })).toBeUndefined();
  });
});

describe("a remote engine's own list", () => {
  it("is written only from the settings overlay's host tab, its keys through platform.secrets; a chat webview's request is refused", async () => {
    const h = await harness({ remote: true, host: "desktop" });
    await h.send({ type: "saveUserModelProvider", requestId: "chat", draft: draft() });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "chat", ok: false });
    expect(h.store.current!.config.providers).toEqual({});
    await withSettingsViewScope("machine", () => h.send({ type: "saveUserModelProvider", requestId: "tab", draft: draft() }));
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "tab", ok: true });
    expect(Object.keys(h.store.current!.config.providers)).toEqual(["lmstudio"]);
    expect([...(await h.platform.secrets.keys())].sort()).toEqual(["damocles.userModels.lmstudio/apiKey", "damocles.userModels.lmstudio/header/X-Secret"]);
    expect(fs.readFileSync(path.join(h.agentDir, "models.json"), "utf8")).not.toContain("sk-handler-secret");
    await withSettingsViewScope("machine", () => h.send({ type: "saveUserModelProvider", requestId: "s", draft: draft({ isNew: false, apiKey: "sk-2" }) }));
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "s", ok: true });
    expect(await h.platform.secrets.get("damocles.userModels.lmstudio/apiKey")).toBe("sk-2");
    await withSettingsViewScope("project", () => h.send({ type: "deleteUserModelProvider", requestId: "p", providerId: "lmstudio" }));
    expect(ackOf(h.sent, "deleteUserModelProviderAck")).toMatchObject({ requestId: "p", ok: false });
  });

  it("refuses the host tab a Location other than Direct, a built-in change and every llama.cpp router request", async () => {
    const h = await harness({ remote: true, host: "desktop" });
    await withSettingsViewScope("machine", () => h.send({ type: "saveUserModelProvider", requestId: "loc", draft: draft({ location: { kind: "thisComputer" } }) }));
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "loc", ok: false, errors: [{ field: "location" }] });
    await withSettingsViewScope("machine", () => h.send({ type: "changeBuiltinModels", requestId: "b", account: "openai", change: { kind: "stopRouting" } }));
    expect(ackOf(h.sent, "changeBuiltinModelsAck")).toMatchObject({ ok: false });
    h.sent.length = 0;
    await withSettingsViewScope("machine", () => h.send({ type: "llamaRouterRequest", providerId: "home", action: { kind: "watch" } }));
    expect(h.sent).toEqual([]);
  });
});

describe("saveUserModelProvider's Location", () => {
  it("keeps a saved host's location and refuses a host this computer does not list", async () => {
    const h = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box" }] });
    await h.send({ type: "saveUserModelProvider", requestId: "gone", draft: draft({ location: { kind: "host", hostId: "h9" } }) });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "gone", ok: false, errors: [{ field: "location" }] });
    await h.send({ type: "saveUserModelProvider", requestId: "ok", draft: draft({ location: { kind: "host", hostId: "h1" } }) });
    expect(ackOf(h.sent, "saveUserModelProviderAck")).toMatchObject({ requestId: "ok", ok: true });
    expect(h.store.current!.sidecar!.providers["lmstudio"]?.location).toEqual({ kind: "host", hostId: "h1" });
  });
});

describe("addUserModelToHost", () => {
  it("writes the asking device's entry on a remote engine and answers the result; a refusal comes back as its text", async () => {
    const addToHost = vi.fn(async (_clientId: string | undefined, provider: string) => (provider === "openai" ? undefined : { message: "Your computer no longer lists extra models for {0}.", args: [provider] }));
    const h = await harness({ remote: true, addToHost });
    await h.send({ type: "addUserModelToHost", provider: "openai" });
    expect(addToHost).toHaveBeenCalledWith("client-a", "openai");
    expect(ackOf(h.sent, "addUserModelToHostResult")).toEqual({ type: "addUserModelToHostResult", provider: "openai", ok: true });
    await h.send({ type: "addUserModelToHost", provider: "anthropic" });
    expect(ackOf(h.sent, "addUserModelToHostResult")).toMatchObject({ provider: "anthropic", ok: false, error: { args: ["anthropic"] } });
    await h.send({ type: "addUserModelToHost", provider: 7 } as unknown as WebviewToExtensionMessage);
    expect(ackOf(h.sent, "addUserModelToHostResult")).toMatchObject({ ok: false });
  });
});

describe("a remote chat's User tab", () => {
  it("gets this computer's list with that chat's host note, and no other view's state carries it", async () => {
    const h = await harness({ host: "desktop", modelHosts: [{ id: "h1", name: "gpu-box" }] });
    const posted: ExtensionToWebviewMessage[] = [];
    const view = { post: (message: ExtensionToWebviewMessage) => void posted.push(message), detached: () => undefined, remoteChat: { hostId: "h1", hostName: "gpu-box", sharedLoopback: false } };
    await h.send({ type: "requestUserModels" }, { view } as unknown as Partial<HandlerContext>);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    const state = (posted[0] as { state: UserModelsState }).state;
    expect(state.chat).toMatchObject({ hostId: "h1", host: "gpu-box" });
    expect(englishText(state.chat!.note)).toBe("This chat runs on gpu-box.");
    expect((await waitForState(h.sent)).chat).toBeUndefined();
  });

  it("says each row holding a chat template variable, a provider's or a built-in provider's, needs an update on a host whose daemon predates them", async () => {
    const remoteChatState = async (templateVarsNeedUpdate: boolean): Promise<UserModelsState> => {
      const h = await harness({
        host: "desktop",
        modelHosts: [{ id: "h1", name: "gpu-box", connected: true, ...(templateVarsNeedUpdate ? { templateVarsNeedUpdate: true as const } : {}) }],
        relayedIds: ["lmstudio"],
        templateVarIds: ["lmstudio", "openai"],
      });
      await h.send({ type: "saveUserModelProvider", requestId: "s", draft: draft() });
      const posted: ExtensionToWebviewMessage[] = [];
      const view = { post: (message: ExtensionToWebviewMessage) => void posted.push(message), detached: () => undefined, remoteChat: { hostId: "h1", hostName: "gpu-box", sharedLoopback: false } };
      await h.send({ type: "requestUserModels" }, { view } as unknown as Partial<HandlerContext>);
      await vi.waitFor(() => expect(posted).toHaveLength(1));
      return (posted[0] as { state: UserModelsState }).state;
    };
    const old = await remoteChatState(true);
    expect(old.providers.find((row) => row.id === "lmstudio")!.reason).toMatchObject({ reason: "needs-update", detail: { host: "gpu-box" } });
    expect(old.builtins.find((entry) => entry.provider === "openai")!.hostReason).toMatchObject({ reason: "needs-update", host: "gpu-box" });
    expect(englishText(old.builtins.find((entry) => entry.provider === "openai")!.hostReason!.text)).toBe("Needs a newer Damocles on gpu-box");
    expect(old.builtins.find((entry) => entry.provider === "anthropic")!.hostReason?.reason).not.toBe("needs-update");
    const current = await remoteChatState(false);
    expect(current.providers.find((row) => row.id === "lmstudio")!.reason).toBeUndefined();
    expect(current.builtins.find((entry) => entry.provider === "openai")!.hostReason?.reason).not.toBe("needs-update");
  });
});

describe("publishing the user models state", () => {
  const states = (sent: ExtensionToWebviewMessage[]) => sent.filter((m): m is Extract<ExtensionToWebviewMessage, { type: "userModelsState" }> => m.type === "userModelsState");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  // a chat start, a verdict or a secret event each notifies, so a burst must not republish once per notice
  it("publishes a burst of user model changes once, with each panel's model list and settings once", async () => {
    const h = await harness();
    for (let i = 0; i < 5; i++) H.userModelsChanged!();
    await settle();
    expect(states(h.sent)).toHaveLength(1);
    expect(h.publishAvailableModels).toHaveBeenCalledTimes(1);
    // stored efforts of user models are checked against the models listed now, so the settings follow the list
    expect(h.sendCurrentSettings).toHaveBeenCalledTimes(1);
    expect(h.sendCurrentSettings).toHaveBeenCalledWith(expect.objectContaining({ id: "panel-1" }), expect.anything(), expect.objectContaining({ key: "/ws" }));
  });

  it("republishes to every panel after a credential change, though one panel asked for the state meanwhile", async () => {
    const h = await harness();
    H.userModelsChanged!();
    await settle();
    (H.runtime as { getClaudeAuthStatus: () => unknown }).getClaudeAuthStatus = () => ({ mode: "apikey" });
    H.authFileChanged!();
    await h.send({ type: "requestUserModels" });
    await settle();
    h.sent.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 250));
    const anthropic = states(h.sent).at(-1)?.state.builtins.find((b) => b.account === "anthropic");
    expect(anthropic && englishText(anthropic.credential)).toBe("Anthropic API key");
  });

  it("discovers the routers once the first settings open of a run has read the models", async () => {
    const router = await routerStub();
    const first = await harness();
    await first.send({ type: "saveUserModelProvider", requestId: "r", draft: routerDraft(router.origin) });
    await settle();
    const before = router.hits.length;
    const h = await harness({ agentDir: first.agentDir, slowInit: true });
    await h.send({ type: "requestUserModels" });
    await vi.waitFor(() => expect(router.hits.slice(before)).toContain("GET /models"));
  });

  it("posts each device's views the credential lines read as that device's client", async () => {
    const remote = createFakeRemoteHost();
    const viewsGot = new Map<string, ExtensionToWebviewMessage[]>([["a", []], ["b", []]]);
    const panelHost = {
      id: "panel-1",
      views: () => [{ clientId: "client-a", viewKey: "a" }, { clientId: "client-b", viewKey: "b" }],
      viewHost: (viewKey: string) => ({ postMessage: async (message: ExtensionToWebviewMessage) => void viewsGot.get(viewKey)!.push(message) }),
    } as unknown as HandlerContext["host"];
    const h = await harness({ remoteHost: remote, panelHost });
    (H.runtime as { getClaudeAuthStatus: () => unknown }).getClaudeAuthStatus = () => ({ mode: runPin()?.clientId === "client-b" ? "apikey" : "allowance" });
    H.userModelsChanged!();
    const credentialOf = (viewKey: string) => {
      const state = states(viewsGot.get(viewKey)!).at(-1)?.state;
      return state && englishText(state.builtins.find((b) => b.account === "anthropic")!.credential);
    };
    await vi.waitFor(() => expect([credentialOf("a"), credentialOf("b")]).toEqual(["Claude sign-in", "Anthropic API key"]));
    expect(states(h.sent)).toHaveLength(2);
  });

  it("republishes only the views of the device whose own credential changed, with its new line", async () => {
    const remote = createFakeRemoteHost();
    const viewsGot = new Map<string, ExtensionToWebviewMessage[]>([["a", []], ["b", []]]);
    const panelHost = {
      id: "panel-1",
      views: () => [{ clientId: "client-a", viewKey: "a" }, { clientId: "client-b", viewKey: "b" }],
      viewHost: (viewKey: string) => ({ postMessage: async (message: ExtensionToWebviewMessage) => void viewsGot.get(viewKey)!.push(message) }),
    } as unknown as HandlerContext["host"];
    await harness({ remoteHost: remote, panelHost, modelRuntime: catalogRuntime() });
    const modes = new Map([["client-a", "allowance"], ["client-b", "apikey"]]);
    (H.runtime as { getClaudeAuthStatus: () => unknown }).getClaudeAuthStatus = () => ({ mode: modes.get(runPin()?.clientId ?? "") });
    const credentialOf = (viewKey: string) => {
      const state = states(viewsGot.get(viewKey)!).at(-1)?.state;
      return state && englishText(state.builtins.find((b) => b.account === "anthropic")!.credential);
    };
    H.userModelsChanged!();
    await vi.waitFor(() => expect([credentialOf("a"), credentialOf("b")]).toEqual(["Claude sign-in", "Anthropic API key"]));
    for (const got of viewsGot.values()) got.length = 0;

    modes.set("client-a", "apikey");
    H.authFileChanged!(true, "client-a");
    await vi.waitFor(() => expect(credentialOf("a")).toBe("Anthropic API key"));
    await settle();
    expect(states(viewsGot.get("a")!)).toHaveLength(1);
    expect(viewsGot.get("b")).toEqual([]);
  });
});

describe("requests made before pi's model runtime started", () => {
  const LISTED = '{\n  "providers": {\n    "lmstudio": { "baseUrl": "http://127.0.0.1:1234/v1", "api": "openai-completions", "apiKey": "none", "models": [{ "id": "qwen" }] },\n    "ollama": { "baseUrl": "http://127.0.0.1:11434/v1", "api": "openai-completions", "apiKey": "none", "models": [{ "id": "llama" }] }\n  }\n}\n';

  it("checks the editor's text against pi's APIs", async () => {
    const h = await harness({ slowInit: true });
    await h.send({ type: "checkUserModelsText", requestId: "c", text: LISTED });
    expect(ackOf(h.sent, "userModelsTextCheck")).toMatchObject({ requestId: "c", problems: [], modelCount: 2 });
  });

  it("deletes a provider", async () => {
    const h = await harness({ slowInit: true });
    fs.writeFileSync(path.join(h.agentDir, "models.json"), LISTED);
    await h.send({ type: "deleteUserModelProvider", requestId: "d", providerId: "ollama" });
    expect(ackOf(h.sent, "deleteUserModelProviderAck")).toMatchObject({ requestId: "d", ok: true });
  });

  it("saves the editor's text", async () => {
    const h = await harness({ slowInit: true });
    await h.send({ type: "requestUserModelsText", requestId: "t" });
    const digest = ackOf(h.sent, "userModelsText")!.digest!;
    await h.send({ type: "saveUserModelsText", requestId: "s", text: LISTED, baseDigest: digest });
    expect(ackOf(h.sent, "saveUserModelsTextAck")).toMatchObject({ requestId: "s", ok: true });
  });
});

describe("a request whose work fails", () => {
  const ask = { type: "requestProviderCatalog", requestId: "c", provider: "dyn", query: "", filter: "all", offset: 0, limit: 50, refresh: true } as WebviewToExtensionMessage;

  it("answers a catalog page whose refresh throws, logging only the error's name", async () => {
    const runtime = catalogRuntime();
    runtime.refresh.mockRejectedValueOnce(Object.assign(new Error("upstream said {\"token\":\"tok-leak\"}"), { name: "FetchError" }));
    const h = await harness({ modelRuntime: runtime, builtinIds: ["bigcloud", "dyn"] });
    await h.send(ask);
    expect(ackOf(h.sent, "providerCatalog")).toMatchObject({ requestId: "c", provider: "dyn", result: { ok: false } });
    expect(JSON.stringify(logged)).not.toContain("tok-leak");
  });

  it("logs a failed refresh of a model list by the error's name and status, never its text", async () => {
    const runtime = catalogRuntime();
    runtime.refresh.mockResolvedValueOnce({ aborted: false, errors: new Map([["dyn", new Error("Catalog answered {\"token\":\"tok-leak\"}")]]) });
    const h = await harness({ modelRuntime: runtime, builtinIds: ["bigcloud", "dyn"] });
    await h.send(ask);
    expect(ackOf(h.sent, "providerCatalog")).toMatchObject({ result: { ok: false } });
    expect(JSON.stringify(logged)).not.toContain("tok-leak");
  });

  it("answers an import whose file dialog throws", async () => {
    const h = await harness();
    vi.spyOn(h.platform.dialogs, "pickFile").mockRejectedValueOnce(new Error("dialog gone"));
    await h.send({ type: "importUserModelsPreview", requestId: "i" }).catch(() => undefined);
    expect(ackOf(h.sent, "importUserModelsPreviewResult")).toMatchObject({ requestId: "i", outcome: { kind: "invalid" } });
  });
});

describe("replies to a malformed request", () => {
  it("echo only a provider id that passed validation", async () => {
    const h = await harness({ modelRuntime: catalogRuntime(), builtinIds: ["bigcloud", "dyn"] });
    await h.send({ type: "requestProviderCatalog", requestId: "c", provider: 7, query: "", filter: "all", offset: 0, limit: 50 } as unknown as WebviewToExtensionMessage);
    expect(ackOf(h.sent, "providerCatalog")).toMatchObject({ requestId: "c", provider: "", result: { ok: false } });
    const remote = await harness({ remote: true });
    await remote.send({ type: "addUserModelToHost", provider: "x".repeat(10_000) });
    expect(ackOf(remote.sent, "addUserModelToHostResult")).toMatchObject({ provider: "", ok: false });
  });
});

describe("a probe from a host's own list", () => {
  it("refuses a Location other than Direct with Save's reason, sending nothing", async () => {
    const server = await listen();
    const h = await harness({ remote: true, host: "desktop" });
    await withSettingsViewScope("machine", () => h.send({ type: "probeUserModelEndpoint", requestId: "p", action: "test", target: { location: { kind: "thisComputer" }, preset: "other", baseUrl: `${server.origin}/v1`, api: "openai-completions", headers: [] } }));
    const outcome = (ackOf(h.sent, "userModelProbeResult")!.result as { outcome: { message: Parameters<typeof englishText>[0] } }).outcome;
    expect(englishText(outcome.message)).toBe("A host's own list holds only endpoints its host reaches directly.");
    expect(server.headers).toEqual([]);
  });
});
