import type { ASSET_SOURCE_PRECEDENCES, CACHE_WARMING_MODES } from "./constants";
import type { ModelVendor } from "../model-vendor";
import type { AccountProviderId } from "../settings-sections";
import type { LocalizedText } from '../localized-text';
import type { EndpointPreset, RouterModelKind, UserModelUnavailableReason } from '../user-models';

export const PERMISSION_MODES = ["default", "acceptEdits", "plan"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export type EffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max" | "ultracode";

/** Selects which role slot a spawned specialist runs under (set by the lead on spawn): `implementor` or
 *  `reviewer` role settings (model + reasoning effort). */
export type SpecialistKind = "implementor" | "reviewer";

/** A team role whose model/effort the user configures: the lead plus the two specialist kinds. The
 *  single source of truth for this union — re-exported by the extension resolver and the webview so the
 *  role identifiers never drift across the message boundary. */
export type TeamRole = "lead" | SpecialistKind;

export interface AutoCompactConfig {
  enabled: boolean;
  /** Compact when context usage crosses this percentage of the window (maps to pi's reserveTokens). */
  triggerPercent: number;
  /** Per-model budgets keyed by `DEFAULT_MODELS[].value`, the same key `damocles.model` uses. */
  modelOverrides?: Record<string, { triggerPercent?: number; keepRecentPercent?: number }>;
}

/** Derived from the runtime tuple so a mode added to one is a compile error in the other. */
export type CacheWarmingMode = (typeof CACHE_WARMING_MODES)[number];

/** Which compat asset source wins on a name collision between equivalently-shaped Claude and Codex assets. */
export type AssetSourcePrecedence = (typeof ASSET_SOURCE_PRECEDENCES)[number];

/** The transcript notices a chat shows, each switched by `damocles.notices.<kind>`. */
export const NOTICE_KINDS = ["cacheMisses", "cacheWarming", "compactionCosts", "reasoningDrops"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];
export type NoticeSettings = Record<NoticeKind, boolean>;

// Equal to the defaults package.json declares for `damocles.notices.*`.
export const NOTICE_DEFAULTS: Readonly<NoticeSettings> = { cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: true };

export function isNoticeKind(value: unknown): value is NoticeKind {
  return (NOTICE_KINDS as readonly unknown[]).includes(value);
}

export type ContextWarningLevel = 'none' | 'warning' | 'soft' | 'critical';

export interface SessionSettings {
  model?: string;
  permissionMode: PermissionMode;
}

export interface ExtensionSettings {
  maxBudgetUsd: number | null;
  taskBudget: number | null;
  permissionMode: PermissionMode;
  defaultPermissionMode: PermissionMode;
  autoCompact: AutoCompactConfig;
  /** `damocles.subagents.maxConcurrent`, read for the chat's folder. */
  subagentsMaxConcurrent: number;
  /** `damocles.notices.*`, read for the chat's folder. */
  notices: NoticeSettings;
  assetSourcePrecedence: AssetSourcePrecedence;
  /** `damocles.memory.autoExtract.enabled` */
  memoryAutoExtract: boolean;
  /** `damocles.memory.profile.enabled` */
  memoryProfile: boolean;
  /** `damocles.memory.rerank.injectMode` is `blocking` */
  memoryInjectRerank: boolean;
  /** `damocles.browser.headless` */
  browserHeadless: boolean;
  /** `damocles.browser.uploadFolderMaxEntries`, from user settings only, clamped to its range. */
  browserUploadFolderMaxEntries: number;
  /** `damocles.browser.uploadFolderMaxSize` in MiB, from user settings only, clamped to its range. */
  browserUploadFolderMaxSize: number;
  cacheWarming: CacheWarmingMode;
  /** `damocles.checkpoints.retentionDays`; 0 keeps checkpoints forever. */
  checkpointRetentionDays: number;
  dangerouslySkipPermissions: boolean;
  /** Workspace default seeded into each new panel's YOLO state; per-panel toggle overrides it. */
  defaultDangerouslySkipPermissions: boolean;
  /** When false, the IDE opened-file/selection context chip starts disabled in new panels. */
  ideContextEnabled: boolean;
  pinnedHeaderHidden: boolean;
  team: TeamRoleSettings;
  background: BackgroundSettings;
  judge: MemoryJudgeSettings;
  explore: ExploreSettings;
}

/** `damocles.background.*`: `model` '' is Automatic, `effort` null is Per job. */
export interface BackgroundSettings {
  model: string;
  effort: EffortLevel | null;
}

/** `damocles.memory.judge*`: `choice` '' is Automatic, else a classifier choice or a catalog model; `effort` null is Per job. */
export interface MemoryJudgeSettings {
  choice: string;
  effort: EffortLevel | null;
}

/** `damocles.explore.*`: `model` '' is Default (the chat's small model), `effort` null is medium. */
export interface ExploreSettings {
  model: string;
  effort: EffortLevel | null;
}

/** One OpenRouter or Radius image model from pi's image catalog. */
export interface ImageModelOption {
  /** The `damocles.imageGeneration.model` value, `<provider>/<id>`. */
  id: string;
  name: string;
  /** The pi provider the list groups it under, and its name; absent from an older core, whose ids are OpenRouter's own. */
  provider?: string;
  providerName?: string;
}

/** The image generation section: `damocles.imageGeneration.enabled` and `.model`, the catalog, and each provider's auth. */
export interface ImageGenerationSettings {
  enabled: boolean;
  /** "" when none is chosen. */
  model: string;
  imageModels: ImageModelOption[];
  /** pi's `hasConfiguredAuth('openrouter')`, the same check the tool's eligibility uses. */
  openRouterConfigured: boolean;
  /** pi's `hasConfiguredAuth('radius')`; absent from an older core. */
  radiusConfigured?: boolean;
}

/**
 * Per-role model + reasoning-effort overrides for agent teams.
 * An empty-string model means "use the active panel model"; a null effort
 * means "use the model default". Persisted to the six `damocles.team.*` keys.
 */
export interface TeamRoleSettings {
  leadModel: string;
  leadEffort: EffortLevel | null;
  implementorModel: string;
  implementorEffort: EffortLevel | null;
  reviewerModel: string;
  reviewerEffort: EffortLevel | null;
}

/**
 * Resolved thinking-control values. Carries one snapshot for the panel's
 * active model and a separate snapshot for the workspace defaults' model —
 * the two are broadcast together via `panelThinkingUpdate` and labeled with
 * `panelModel` / `defaultsModel`.
 *
 * Field scoping:
 * - `effort` is **model-scoped** — the value belongs to a specific model and
 *   is only meaningful when read alongside the matching model identifier.
 * - `thinkingDisabled` is **model-agnostic** — a single boolean per panel /
 *   per workspace, never keyed by model.
 */
export interface PanelThinkingState {
  thinkingDisabled: boolean;
  effort: EffortLevel | null;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  description: string;
  contextWindow?: number;
  supportsEffort?: boolean;
  supportedEffortLevels?: EffortLevel[];
  supportsAdaptiveThinking?: boolean;
  /** Effort applied when the user has set none for this model. Unset models fall through to pi's own
   *  default. Must be a member of `supportedEffortLevels`. */
  defaultEffort?: EffortLevel;
  /** pi thinks on this model whatever level is requested, so the disable-thinking control is a no-op.
   *  For a catalog model, true exactly when pi's metadata has `thinkingLevelMap.off: null` in every catalog serving it
   *  (drift-guarded by pi-models.test.ts); for a user model, when the model runtime's model has it, which a Claude model's
   *  entry may leave to `withClaudeDefaults`. Every StepFun, MiniMax, xAI, Kimi Code and Meta entry has it. GitHub Copilot's
   *  GPT-6 Luna has it although pi maps its `off` to `none`, because pi sends GitHub Copilot no reasoning parameter for
   *  `off` (`api/openai-responses.js:295` in pi-ai 1.10.0) and the model reasons at its own default. */
  thinkingAlwaysOn?: boolean;
  /** Backend dispatcher. Omitted defaults to "anthropic" for backwards compatibility. */
  backend?: "anthropic" | "openai";
  /** Literal model ID sent in the Codex request body; may differ from `value`. */
  openaiModelId?: string;
  /** Canonical pi provider for catalog models that are neither first-party Anthropic nor OpenAI, and for a built-in
   *  provider's extra model (whose `value` is `<provider>/<id>`, resolved outside the catalog). When set on a catalog
   *  entry, resolution routes via registry.find(piProvider, value); `backend` stays unset so the non-OpenAI reasoning UI
   *  path is used. A closed union so a typo can't silently fall through to the Anthropic resolution branch. */
  piProvider?: "stepfun" | "deepseek" | "minimax" | "xai" | "kimi-coding" | "meta" | "github-copilot" | "openrouter";
  /** pi's model id under `piProvider` when it differs from `value`: a value must be unique across the catalog, and
   *  GitHub Copilot serves ids other providers' entries use (`github-copilot/<pi id>`). */
  piModelId?: string;
  /** True when the provider bills a flat subscription (no per-token dollar cost), so dollar-budget
   *  enforcement does not apply. Set for StepFun, Kimi Code and GitHub Copilot, catalog models and built-in extras alike, with every credential; unset (metered) for
   *  DeepSeek, MiniMax, xAI and Meta. A MiniMax model also bills flat while its applied key is a subscription
   *  key (`CustomProviderDef.flatFeeKey`), and a GitHub Copilot model bills dollars while GitHub bills the account by
   *  tokens (`PiRuntime.tokenBilledProviders`). */
  flatFee?: boolean;
  /** The model's training-data cutoff as the system prompt states it ("June 2026"); unset when unknown, which states none. */
  knowledgeCutoff?: string;
  /** Why the chat cannot run this model: a remote chat's provider endpoint is a loopback address of the client, the
   *  provider's sign-in lists the models of the user's plan and this one is not among them, a user model's reason, or a
   *  remote chat's model of a provider a host pi package sends, which only the host's own credential serves (`text` names the fix). */
  unavailable?:
    | { reason: "loopback-endpoint"; endpoint: string }
    | { reason: "not-in-plan"; provider: AccountProviderId }
    | { reason: UserModelUnavailableReason }
    | { reason: "host-credential"; text: LocalizedText };
  /** A remote chat runs this model on the host's own credential (its environment, AWS profile or Google ADC), since the client holds none for its provider. */
  credentialSource?: "host";
  /** Set by core for a model outside the catalog; its `value` is `<provider>/<model id>`. `packageName`: the pi package that registered an `extension` model, for the "From <package>" badge. */
  origin?: { kind: "user" | "host" | "extension" | "piProvider"; provider: string; providerName: string; preset?: EndpointPreset; virtual?: true; packageName?: string };
  /** Whether any cost field of a model outside the catalog is non-zero; an unpriced user model is never dollar-billed. A built-in
   *  extra has none where every credential bills flat, and is `unpriced` only while its credential bills dollars (`markUnpricedSpend`). */
  pricing?: "priced" | "unpriced";
  /** The gateway `host:port` a built-in provider is routed through. */
  routedThrough?: string;
  /** A llama.cpp router model's state: `progress` 0..100 while loading, `detail` the picker's state line, `tooltip` a sleeping model's "Wakes on the next message." */
  routerState?: { state: "unloaded" | "loading" | "loaded" | "sleeping" | "failed"; progress?: number; detail?: LocalizedText; tooltip?: LocalizedText };
  /** A llama.cpp router model's kind as its router's latest discovery classified it; a preset id it names is escaped display text. */
  routerKind?: RouterModelKind;
  /** How the chat reaches a model whose endpoint lives on a machine of its own (docs/custom-models.md "Reach"); absent while `unavailable`. */
  reach?: LocalizedText;
  /** The short form of `reach` the picker's group head shows: `Through this computer`, `Through <host>`. */
  reachChip?: LocalizedText;
  /** Set only when the server reported the model's capabilities without tool calling. */
  toolCalling?: "no";
  /** Set only for a user model whose input lacks images. */
  imageInput?: false;
  /** The arguments of an `unavailable` user-model reason. `hostId`: the host-store id of an `endpoint-host-offline` host, which Connect names. */
  unavailableDetail?: { host?: string; hostId?: string; computer?: string; field?: string; api?: string };
}

/** How a credential pays for the cost recorded at API rates: a charge (`dollarBilled`, the budget applies), and of that, one priced at the provider's own rates (`estimatedCharge`). */
export interface CostBilling {
  dollarBilled: boolean;
  estimatedCharge?: true;
}

export interface AccountInfo {
  organization?: string;
  model?: string;
  /** False on a flat subscription, where a rendered dollar cost is an estimate rather than a charge. */
  dollarBilled: boolean;
  /** A charge the provider prices at its own token rates (a GitHub Copilot account GitHub bills by tokens), so the cost recorded at API rates is an estimate of it. */
  estimatedCharge?: true;
  /** A remote host's Claude chat bills extra usage although its client chose the allowance: the host's bundled plugin did not load. */
  allowanceUnavailable?: true;
  /** The vendors the chat's model picker lists (`PiRuntime.pickerProviders`); absent before the model runtime exists. */
  pickerProviders?: ModelVendor[];
}

/** Why a provider sign-in ended without a credential. */
/** `denied`: the provider refused the sign-in; `remote`: a remote chat's core, which never changes this computer's sign-ins. */
export type ProviderSignInErrorKind = "cancelled" | "expired" | "denied" | "input" | "network" | "provider" | "remote";

/** `message` is core's fixed text for `kind`, never the provider's or pi's error text. */
export interface ProviderSignInError {
  kind: ProviderSignInErrorKind;
  message: LocalizedText;
  status?: number;
}

/** One provider's sign-in flow as core runs it; `expiresAt` is epoch ms. */
export type ProviderSignInState =
  | { phase: "idle"; error?: ProviderSignInError }
  | { phase: "starting" }
  | { phase: "prompt"; prompt: "enterpriseDomain"; invalid?: true }
  | { phase: "deviceCode"; userCode: string; verificationUri: string; expiresAt?: number }
  | { phase: "browser"; paste: boolean; invalid?: true }
  | { phase: "finishing" };

/** A pi provider whose classifier models can serve the memory judges; its credential is the provider's own. */
export type ClassifierProvider = "typesafe" | "openrouter" | "openai" | "github-copilot" | "opencode" | "opencode-go" | "baseten" | "radius";

/** A classifier model in pi's catalog, addressed as `getModelOfType('classifier', provider, id)`. */
export interface ClassifierModelRef {
  provider: ClassifierProvider;
  id: string;
}

/** A classifier model the Memory judge select offers; `name` is the catalog's. */
export interface ClassifierModelInfo extends ClassifierModelRef {
  name: string;
}

/** Why a classifier provider's credential was refused: HTTP 401, 402 or 403. */
export type ClassifierRejection = "unauthorized" | "payment-required" | "forbidden";

/** Why a classifier cannot serve the memory judges: no key, neither key nor sign-in (OpenRouter, Radius), ChatGPT is the active OpenAI credential, or no sign-in (GitHub Copilot). */
export type ClassifierCredential = "ok" | "no-key" | "no-key-or-sign-in" | "chatgpt-active" | "signed-out";

/** Why a Memory judge chosen in `damocles.memory.judge` cannot run; `unrecognized`: the stored value is no judge this version offers. */
export type MemoryJudgeUnavailable = Exclude<ClassifierCredential, "ok"> | "rejected" | "not-in-plan" | "unrecognized" | "not-in-catalog";

/**
 * The model the memory contradiction judge and reranks run on. `model` is `<provider>/<id>`. `unknown`: no
 * classifier key, and the judge model is resolved only once a chat has started pi. `forced`: the chosen
 * judge that cannot run, which never falls back to another.
 */
export type MemoryJudge = (
  | { kind: "classifier"; via: ClassifierProvider; id: string }
  | { kind: "model"; model: string }
  | { kind: "none"; forced?: { choice: string; reason: MemoryJudgeUnavailable } }
  | { kind: "unknown" }
) & {
  /** Configured classifier providers the judges skip because their credential was refused. */
  rejected?: { via: ClassifierProvider; reason: ClassifierRejection }[];
};

export interface BudgetWarningInfo {
  currentSpend: number;
  limit: number;
  percentUsed: number;
}
