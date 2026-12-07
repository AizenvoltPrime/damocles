import type { Platform } from "../../../../platform/platform";
import { PROVIDER_SECRET_KEYS } from "../../../pi-session/explore-providers";
import { PiRuntime } from "../../../pi-session/pi-runtime";
import { providerKeyStored } from "../../../pi-session/custom-providers";
import { TYPESAFE_SECRET_KEY } from "../../../pi-session/provider-defs";
import { piProviderSecretKey } from "../../../pi-session/user-models/pi-providers";
import { clientKeySaved, clientPrefersApiKey } from "../../../client-snapshots";
import { readProviderSignIns } from "../../../pi-session/provider-auth";
import { CLASSIFIER_ENV_KEYS, CLASSIFIER_PROVIDERS, builtinClassifierModels, classifierCredential, memoryJudgeOf, pickClassifierModel } from "../../../pi-session/classifier-model";
import { OPENAI_API_KEY_SECRET, openaiAuthStatus, readOpenAIAuthFromDisk, readPreferOpenAIApiKey } from "../../../pi-session/openai-auth";
import { PI_AGENT_DIR } from "../../../pi-session/agent-dir";
import { splitUserModelValue } from "../../../pi-session/pi-models";
import { MEMORY_JUDGE_SETTING, forcedClassifierOf, isKnownMemoryJudgeChoice, memoryJudgeChoiceOf } from "../../../../shared/memory-judge";
import type { ExtensionToWebviewMessage } from "../../../../shared/types/messages";
import type { ClassifierCredential, ClassifierProvider, MemoryJudge } from "../../../../shared/types/settings";

/** The SecretsStore key Damocles keeps each classifier provider's API key under; GitHub Copilot takes only a sign-in. */
const CLASSIFIER_SECRET_KEYS: Readonly<Record<Exclude<ClassifierProvider, "github-copilot">, string>> = {
  typesafe: TYPESAFE_SECRET_KEY,
  openrouter: PROVIDER_SECRET_KEYS.openrouter,
  openai: OPENAI_API_KEY_SECRET,
  opencode: piProviderSecretKey("opencode"),
  "opencode-go": piProviderSecretKey("opencode-go"),
  baseten: piProviderSecretKey("baseten"),
  radius: piProviderSecretKey("radius"),
};

/** Whether `key` is a secret the pre-start judge status reads. */
export function isClassifierSecret(key: string): boolean {
  return Object.values(CLASSIFIER_SECRET_KEYS).includes(key);
}

/**
 * Until a chat has started pi, the judge is read from the stored keys, the stored sign-ins, the OpenAI auth state, pi's
 * environment keys and pi's shipped classifier catalog alone, and a judge model is unknown.
 */
export async function memoryJudgeStatus(platform: Platform): Promise<Extract<ExtensionToWebviewMessage, { type: "memoryJudgeStatus" }>> {
  if (PiRuntime.exists && PiRuntime.get().memoryJudgeKnown) {
    const runtime = PiRuntime.get();
    return { type: "memoryJudgeStatus", memoryJudge: runtime.describeMemoryJudge(), classifierCredentials: runtime.classifierCredentials(), classifierModels: runtime.classifierModels() };
  }
  // Bounded, as the settings reply waits on this status; a read that did not answer leaves the judge unknown, so this rejects.
  const hasKey = async (provider: keyof typeof CLASSIFIER_SECRET_KEYS): Promise<boolean> => {
    // a daemon's core: the key is the client's, known from its clientAuth, never read
    if (platform.remote) return clientKeySaved(platform.remote, provider);
    const key = CLASSIFIER_SECRET_KEYS[provider];
    const stored = await providerKeyStored((k) => platform.secrets.get(k), key);
    if (stored === undefined) throw new Error(`the secret store did not answer for ${key}`);
    return stored;
  };
  const inEnv = (provider: ClassifierProvider): boolean => (process.env[CLASSIFIER_ENV_KEYS[provider]] ?? "").length > 0;
  const keyProviders = Object.keys(CLASSIFIER_SECRET_KEYS) as (keyof typeof CLASSIFIER_SECRET_KEYS)[];
  const [stored, classifierModels] = await Promise.all([
    Promise.all(keyProviders.map(async (provider) => [provider, await hasKey(provider)] as const)).then((entries) => Object.fromEntries(entries) as Record<keyof typeof CLASSIFIER_SECRET_KEYS, boolean>),
    builtinClassifierModels(),
  ]);
  const openai = openaiAuthStatus(readOpenAIAuthFromDisk(PI_AGENT_DIR), stored.openai);
  // on a daemon's core auth.json reads as the pinned (else acting) client's sign-ins, as for the key status
  const signIns = readProviderSignIns(PI_AGENT_DIR);
  const keyed = (provider: ClassifierProvider): boolean => {
    if (provider === "openai") return openai.apiKey || openai.chatgpt || inEnv("openai");
    const key = provider !== "github-copilot" && stored[provider];
    return key || inEnv(provider) || signIns?.[provider]?.type === "oauth";
  };
  const preferApiKey = platform.remote ? clientPrefersApiKey(platform.remote, "openai") : readPreferOpenAIApiKey(platform.settings);
  const classifierCredentials = Object.fromEntries(
    CLASSIFIER_PROVIDERS.map((provider) => [provider, classifierCredential(provider, keyed, { status: openai, preferApiKey })]),
  ) as Record<ClassifierProvider, ClassifierCredential>;
  const inCatalog = ({ provider, id }: { provider: ClassifierProvider; id: string }): boolean => classifierModels.some((model) => model.provider === provider && model.id === id);
  const choice = memoryJudgeChoiceOf(platform.settings.get<string>(MEMORY_JUDGE_SETTING, ""));
  const forced = forcedClassifierOf(choice);
  let memoryJudge: MemoryJudge = { kind: "unknown" };
  if (!isKnownMemoryJudgeChoice(choice, PiRuntime.currentUserModels())) {
    // a user model's value is known only once pi has listed the user's models, so until then the judge stays unknown
    if (splitUserModelValue(choice) === undefined) memoryJudge = memoryJudgeOf(null, null, [], { choice, reason: "unrecognized" });
  } else if (choice === "") {
    const classifier = pickClassifierModel((ref) => classifierCredentials[ref.provider] === "ok" && inCatalog(ref));
    if (classifier) memoryJudge = memoryJudgeOf(classifier, null);
  } else if (forced) {
    const credential = classifierCredentials[forced.provider];
    if (credential !== "ok") memoryJudge = memoryJudgeOf(null, null, [], { choice, reason: credential });
    else memoryJudge = inCatalog(forced) ? memoryJudgeOf(forced, null) : memoryJudgeOf(null, null, [], { choice, reason: "not-in-catalog" });
  }
  return { type: "memoryJudgeStatus", memoryJudge, classifierCredentials, classifierModels };
}
