import type { AssetSourcePrecedence, CacheWarmingMode, EffortLevel, ModelInfo } from './settings';

/** Sentinel marking a block the HUMAN made at an approval prompt. The text after it is their reason. */
export const FEEDBACK_MARKER = "The user provided the following reason for the rejection:";

/**
 * Sentinel marking a block the RUNTIME made without asking the human — a settings permission rule,
 * plan mode, a read-only agent's toolset, or a configured PreToolUse hook.
 *
 * Deliberately separate from {@link FEEDBACK_MARKER}, whose wording ("the user provided...") is a
 * claim about the human. Reusing it for an automatic block tells the model the user refused something
 * the user was never asked about, and a model that believes it was overruled by a person stops and
 * asks instead of adapting to the constraint it actually hit. Both markers render the call as
 * "denied"; only the attribution differs.
 */
export const POLICY_BLOCK_MARKER = "Blocked by Damocles policy:";

/**
 * The longest free text one prompt answer carries, in UTF-16 code units: an approval's feedback, a design approval's note and a
 * theme card's note. Their inputs hold it as `maxlength` and the message router refuses a longer one, so the two must stay equal.
 */
export const MAX_PROMPT_ANSWER_CHARS = 10_000;

/**
 * Prompt-cache TTL (ms): idle gaps at or beyond this are worth mentioning as the likely cause of a
 * cache miss. Mirrors pi's `core/cache-stats.ts` CACHE_TTL_MS (Anthropic default 5-min prompt-cache
 * TTL). Single source of truth shared by the extension detector (`cache-stats.ts`) and the webview
 * notice (`CacheMissNotice.vue`) so the emit threshold and the display idle-hint can never diverge.
 */
export const CACHE_TTL_MS: number = 5 * 60 * 1000;
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_FALLBACK_MODEL = "claude-opus-5-5";

/**
 * Ordered substitutes tried when a requested model does not resolve against pi's model registry.
 *
 * pi ships a bundled catalog and refreshes it from the network, so a catalog entry can be unresolvable
 * on an install that is offline or has not refreshed yet. Without this, resolution walks
 * {@link DEFAULT_MODELS} from the top — which is ordered by capability, not price — and silently seats
 * the user on a costlier model than they asked for: an Anthropic user who cannot reach Opus 5.5 would
 * land on Fable 5.2 at $8/$40 rather than Sonnet 5.5 at $2/$10. Every substitute must itself be a
 * {@link DEFAULT_MODELS} entry; `pi-session.ts` only tries substitutes that pass `isCurated`.
 */
export const MODEL_SUBSTITUTES: Readonly<Record<string, readonly string[]>> = {
  "claude-opus-5-5": ["claude-sonnet-5-5"],
};

export const DEFAULT_MODELS: ModelInfo[] = [
  {
    value: "claude-fable-5-2",
    displayName: "Fable 5.2",
    description: "Anthropic's most capable model for the most demanding work",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    thinkingAlwaysOn: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "claude-opus-5-5",
    displayName: "Opus 5.5",
    description: "Most capable model for agentic work",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    defaultEffort: 'high',
    thinkingAlwaysOn: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "claude-sonnet-5-5",
    displayName: "Sonnet 5.5",
    description: "Best balance of speed and capability",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    defaultEffort: 'high',
    thinkingAlwaysOn: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "claude-haiku-5-5",
    displayName: "Haiku 5.5",
    description: "Fastest model",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
    knowledgeCutoff: "June 2026",
  },
  {
    value: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    description: "Most capable OpenAI model",
    contextWindow: 272_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    backend: "openai",
    openaiModelId: "gpt-6.3-astra",
    thinkingAlwaysOn: true,
    knowledgeCutoff: "May 2026",
  },
  {
    value: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    description: "GPT-6.2 model for complex coding and agentic work",
    contextWindow: 272_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    backend: "openai",
    openaiModelId: "gpt-6.2-sol",
    thinkingAlwaysOn: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    description: "Fast GPT-6.1 model for visual reasoning and computer use",
    contextWindow: 272_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    backend: "openai",
    openaiModelId: "gpt-6.1-terra",
    knowledgeCutoff: "June 2026",
  },
  {
    value: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    description: "Fast, cost-efficient GPT-6 model",
    contextWindow: 272_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    backend: "openai",
    openaiModelId: "gpt-6-luna",
    knowledgeCutoff: "May 2026",
  },
  {
    value: "step-5-preview",
    displayName: "Step 5 Preview",
    description: "StepFun reasoning model (step-plan subscription)",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    thinkingAlwaysOn: true,
    piProvider: "stepfun",
    flatFee: true,
  },
  {
    value: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    description: "DeepSeek's most capable reasoning model",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['high', 'max'],
    piProvider: "deepseek",
  },
  {
    value: "deepseek-flash",
    displayName: "DeepSeek V4.1 Flash",
    description: "Fast, cost-efficient DeepSeek reasoning model",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    piProvider: "deepseek",
  },
  {
    value: "MiniMax-M4",
    displayName: "MiniMax M4",
    description: "MiniMax's most capable reasoning model",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "minimax",
  },
  {
    value: "MiniMax-M3.1-Flash",
    displayName: "MiniMax M3.1 Flash",
    description: "Fast, cost-efficient MiniMax reasoning model",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "minimax",
  },
  {
    value: "grok-4.7",
    displayName: "Grok 4.7",
    description: "xAI's reasoning model",
    contextWindow: 500_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    thinkingAlwaysOn: true,
    piProvider: "xai",
  },
  {
    value: "k3",
    displayName: "K3",
    description: "Kimi Code's most capable model",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "kimi-coding",
    flatFee: true,
  },
  {
    value: "kimi-for-coding",
    displayName: "Kimi for Coding",
    description: "Fast, cost-efficient Kimi Code model",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'high', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "kimi-coding",
    flatFee: true,
  },
  {
    value: "muse-spark-1.3",
    displayName: "Muse Spark 1.3",
    description: "Fast, cost-efficient Meta Muse reasoning model",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "meta",
  },
  {
    value: "muse-wonder-1.0",
    displayName: "Muse Wonder 1.0",
    description: "Meta Muse's most capable model",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "meta",
  },
  {
    value: "muse-ember-1.1",
    displayName: "Muse Ember 1.1",
    description: "Meta Muse's lowest-cost reasoning model",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "meta",
  },
  {
    value: "github-copilot/claude-fable-5.2",
    displayName: "Fable 5.2",
    description: "Anthropic's Fable 5.2 through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "claude-fable-5.2",
    flatFee: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "github-copilot/claude-opus-5.5",
    displayName: "Opus 5.5",
    description: "Anthropic's Opus 5.5 through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "claude-opus-5.5",
    flatFee: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "github-copilot/claude-sonnet-5.5",
    displayName: "Sonnet 5.5",
    description: "Anthropic's Sonnet 5.5 through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "claude-sonnet-5.5",
    flatFee: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "github-copilot/claude-haiku-5.5",
    displayName: "Haiku 5.5",
    description: "Anthropic's Haiku 5.5 through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    piProvider: "github-copilot",
    piModelId: "claude-haiku-5.5",
    flatFee: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "github-copilot/gpt-6.2-astra",
    displayName: "GPT-6.2 Astra",
    description: "OpenAI's GPT-6.2 Astra through GitHub Copilot",
    contextWindow: 1_050_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gpt-6.2-astra",
    flatFee: true,
    knowledgeCutoff: "May 2026",
  },
  {
    value: "github-copilot/gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    description: "OpenAI's GPT-6.2 Sol through GitHub Copilot",
    contextWindow: 1_050_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gpt-6.2-sol",
    flatFee: true,
    knowledgeCutoff: "June 2026",
  },
  {
    value: "github-copilot/gpt-6-astra",
    displayName: "GPT-6 Astra",
    description: "OpenAI's GPT-6 Astra through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gpt-6-astra",
    flatFee: true,
    knowledgeCutoff: "April 2026",
  },
  {
    value: "github-copilot/gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    description: "OpenAI's GPT-6.1 Sol through GitHub Copilot",
    contextWindow: 1_050_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gpt-6.1-sol",
    flatFee: true,
    knowledgeCutoff: "April 2026",
  },
  {
    value: "github-copilot/gpt-6-luna",
    displayName: "GPT-6 Luna",
    description: "OpenAI's GPT-6 Luna through GitHub Copilot",
    contextWindow: 1_000_000,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gpt-6-luna",
    flatFee: true,
    knowledgeCutoff: "May 2026",
  },
  {
    value: "github-copilot/gemini-4-carbon",
    displayName: "Gemini 4 Carbon",
    description: "Google's Gemini 4 Carbon through GitHub Copilot",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gemini-4-carbon",
    flatFee: true,
  },
  {
    value: "github-copilot/gemini-4-neon",
    displayName: "Gemini 4 Neon",
    description: "Google's Gemini 4 Neon through GitHub Copilot",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gemini-4-neon",
    flatFee: true,
  },
  {
    value: "github-copilot/gemini-4-hydrogen",
    displayName: "Gemini 4 Hydrogen",
    description: "Google's Gemini 4 Hydrogen through GitHub Copilot",
    contextWindow: 1_048_576,
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'],
    thinkingAlwaysOn: true,
    piProvider: "github-copilot",
    piModelId: "gemini-4-hydrogen",
    flatFee: true,
  },
];

/**
 * Maps retired catalog values to their successors, across every provider. Used to transparently migrate
 * stored `damocles.model` values (write-back at activation + read-mapping defense-in-depth). Keyed by catalog value,
 * never by pi id, so retiring `gpt-6-luna` cannot rewrite `github-copilot/gpt-6-luna`. Resolved in a single lookup,
 * so every value must be a {@link DEFAULT_MODELS} entry, never another retired id.
 */
export const LEGACY_MODEL_MAP: Record<string, string> = {
  'gpt-5.5': 'gpt-6.2-sol',
  'gpt-5.3-codex': 'gpt-6.2-sol',
  'gpt-5.4': 'gpt-6.2-sol',
  'gpt-5.4-mini': 'gpt-6-luna',
  'gpt-5.2': 'gpt-6-luna',
  'gpt-5.6-sol': 'gpt-6.2-sol',
  'gpt-5.6-terra': 'gpt-6.1-terra',
  'gpt-5.6-luna': 'gpt-6-luna',
  'gpt-6-sol': 'gpt-6.2-sol',
  'gpt-6-astra': 'gpt-6.3-astra',
  'gpt-6.2-astra': 'gpt-6.3-astra',
  'gpt-6.1-sol': 'gpt-6.2-sol',
  'claude-fable-5': 'claude-fable-5-2',
  'claude-fable-5-1': 'claude-fable-5-2',
  'claude-opus-5': 'claude-opus-5-5',
  'claude-opus-4-8': 'claude-opus-5-5',
  'claude-sonnet-5': 'claude-sonnet-5-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-5-5',
  'deepseek-v4-flash': 'deepseek-flash',
  'step-3.7-flash': 'step-5-preview',
  'github-copilot/gemini-4-argon': 'github-copilot/gemini-4-carbon',
  'github-copilot/gemini-3.8-flash': 'github-copilot/gemini-4-hydrogen',
};

/** Whether the disable-thinking switch has any effect on this model. OpenAI models are driven by effort
 *  alone, and pi thinks on a `thinkingAlwaysOn` model whatever level is requested. */
export function thinkingDisableApplies(info: ModelInfo | undefined): boolean {
  return info?.backend !== "openai" && info?.thinkingAlwaysOn !== true;
}

/** Returns the successor for a retired model id, or the value unchanged if not retired. */
export function migrateLegacyModelValue(value: string): string {
  // Own-property lookup guards against inherited keys ("toString", "constructor") resolving to
  // prototype members instead of a real mapping.
  const mapped = Object.hasOwn(LEGACY_MODEL_MAP, value) ? LEGACY_MODEL_MAP[value] : undefined;
  return mapped ?? value;
}

/**
 * Per-model effort-value renames driven by pi metadata changes. pi 0.80.6 renamed DeepSeek's
 * `thinkingLevelMap` top level from `xhigh → max` (deepseek.models.ts: `{"high":"high","max":"max"}`,
 * previously `{"high":"high","xhigh":"max"}`), so `xhigh` no longer exists for DeepSeek. A stored
 * `effortByModel: { "deepseek-v4-pro": "xhigh" }` would otherwise be coerced to null and silently
 * downgraded to `medium`, so it must be value-migrated to `max` (an upward rename, matching pi's own
 * direction) at activation. Keyed by current catalog id → { oldLevel: newLevel }; an entry stored under
 * a retired id takes its successor's renames before the re-key clamps it. Extend this as future pi
 * metadata renames land.
 */
export const LEGACY_EFFORT_VALUE_MAP: Record<string, Partial<Record<EffortLevel, EffortLevel>>> = {
  'deepseek-v4-pro': { xhigh: 'max' },
  'deepseek-flash': { xhigh: 'max' },
};

/** The full `EffortLevel` union as a runtime array — the single source of truth for validating stored
 *  effort strings. `satisfies` keeps it in lockstep with the type (a new level fails to compile here). */
export const EFFORT_LEVELS: readonly EffortLevel[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

/** The reasoning-effort levels a team role, Explore, Background or the memory judge may run at: the `EffortLevel`
 *  union minus `none`. GPT-6 Luna advertises `none` for chats and Defaults only; the role setters refuse it and their
 *  reads drop it (enums drift-guarded by team-settings-contributions.test.ts). */
export const ROLE_EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];

/** Validate an arbitrary settings string as an `EffortLevel`, returning `null` for `''`/unknown values.
 *  Replaces unchecked `as EffortLevel` casts on raw config reads. */
export function parseEffortLevel(value: string): EffortLevel | null {
  return (EFFORT_LEVELS as readonly string[]).includes(value) ? (value as EffortLevel) : null;
}

/** The prompt-cache warming modes, in the order the settings UI offers them. `CacheWarmingMode` is
 *  derived from this tuple, so the union and the runtime list cannot drift. */
export const CACHE_WARMING_MODES: readonly ['off', 'streaming', 'idle'] = ['off', 'streaming', 'idle'];

/** pi coerces any out-of-enum cache-warming mode to its default, `"idle"` (pi-coding-agent 1.10.0
 *  settings-defaults.js:64, read by settings-manager.js:748), so every extension-side fallback must be this value or
 *  the seed file on disk disagrees with what pi does. The package.json contribution default is the one copy outside
 *  TypeScript, pinned by cache-warming.test.ts. */
export const DEFAULT_CACHE_WARMING: CacheWarmingMode = 'idle';

/** Validate an arbitrary stored or posted value as a `CacheWarmingMode`, falling back to the default.
 *  Replaces unchecked `as CacheWarmingMode` casts on config reads and webview input. */
export function parseCacheWarmingMode(value: unknown): CacheWarmingMode {
  return (CACHE_WARMING_MODES as readonly unknown[]).includes(value) ? (value as CacheWarmingMode) : DEFAULT_CACHE_WARMING;
}

/** `damocles.subagents.maxConcurrent`'s range; its package.json `minimum`, `maximum` and `default` must equal these. */
export const SUBAGENT_CONCURRENCY_MIN = 1;
export const SUBAGENT_CONCURRENCY_MAX = 16;
export const DEFAULT_SUBAGENT_CONCURRENCY = 4;

/** The limit a stored `damocles.subagents.maxConcurrent` value runs with: a whole number in range, else the default. */
export function clampSubagentConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SUBAGENT_CONCURRENCY;
  return Math.min(SUBAGENT_CONCURRENCY_MAX, Math.max(SUBAGENT_CONCURRENCY_MIN, Math.floor(value)));
}

/** A setting's whole-number range; its package.json `minimum`, `maximum` and `default` must equal these. */
export interface WholeNumberRange {
  readonly min: number;
  readonly max: number;
  readonly default: number;
}

/** Bytes in one MiB. */
export const MIB: number = 1024 * 1024;

/** Counts every entry below the folder: files, folders, links and any other entry. */
export const UPLOAD_FOLDER_MAX_ENTRIES_SETTING = 'damocles.browser.uploadFolderMaxEntries';
export const UPLOAD_FOLDER_MAX_ENTRIES: WholeNumberRange = { min: 1, max: 100_000, default: 10_000 };
/** In MiB. */
export const UPLOAD_FOLDER_MAX_SIZE_SETTING = 'damocles.browser.uploadFolderMaxSize';
export const UPLOAD_FOLDER_MAX_SIZE: WholeNumberRange = { min: 1, max: 10_240, default: 500 };

/** The value a stored whole-number setting runs with: clamped into range, and the default for a value that is no number. */
export function clampWholeNumber(value: unknown, range: WholeNumberRange): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return range.default;
  return Math.min(range.max, Math.max(range.min, Math.floor(value)));
}

/** `damocles.assetSourcePrecedence`'s values, in the order the settings UI offers them; package.json's enum must match. */
export const ASSET_SOURCE_PRECEDENCES: readonly ['claude', 'codex'] = ['claude', 'codex'];

/** Any value outside the enum reads as `claude`, the contributed default. */
export function parseAssetSourcePrecedence(value: unknown): AssetSourcePrecedence {
  return value === 'codex' ? 'codex' : 'claude';
}

/** Apply a model's pi-metadata effort rename (e.g. DeepSeek `xhigh → max` in pi 0.80.6) to a stored
 *  effort. Returns the effort unchanged when the model has no rename or the value is not renamed. Mirrors
 *  the write-back migration in `migrateLegacyModelSetting` as read-side defense-in-depth for team slots. */
export function migrateLegacyEffortValue(model: string, effort: EffortLevel): EffortLevel {
  const renames = Object.hasOwn(LEGACY_EFFORT_VALUE_MAP, model) ? LEGACY_EFFORT_VALUE_MAP[model] : undefined;
  return renames?.[effort] ?? effort;
}

/**
 * A stored effort setting that `model` supports after its pi rename; `null` for unset, no model or an unsupported level.
 * `info` is the model's entry, which a caller passes for a model outside the catalog.
 */
export function supportedStoredEffort(model: string, stored: string, info: ModelInfo | undefined = DEFAULT_MODELS.find((m) => m.value === model)): EffortLevel | null {
  const parsed = parseEffortLevel(stored);
  if (parsed === null || model === '') return null;
  const effort = migrateLegacyEffortValue(model, parsed);
  return info?.supportedEffortLevels?.includes(effort) ? effort : null;
}

/** {@link supportedStoredEffort} for a team role, Explore, Background or memory-judge setting, which never runs at `none`. */
export function supportedRoleEffort(model: string, stored: string, info?: ModelInfo): EffortLevel | null {
  const effort = supportedStoredEffort(model, stored, info);
  return effort !== null && ROLE_EFFORT_LEVELS.includes(effort) ? effort : null;
}

/**
 * An effort stored under a retired id, carried to its successor `model`: renamed before the clamp, which would otherwise
 * lower a renamed level to the successor's lowest. An unsupported level clamps up to the successor's lowest reasoning
 * level, never to `none`.
 */
export function carryRetiredEffort(model: string, stored: EffortLevel | null): EffortLevel | null {
  if (stored === null) return null;
  const effort = migrateLegacyEffortValue(model, stored);
  const supported = DEFAULT_MODELS.find((m) => m.value === model)?.supportedEffortLevels;
  if (!supported || supported.includes(effort)) return effort;
  return supported.find((level) => level !== 'none') ?? effort;
}

/** The ids `effortByModel` may hold `model`'s entry under: its own, then every retired id that maps to it. */
export function effortByModelIds(model: string): string[] {
  return [model, ...Object.keys(LEGACY_MODEL_MAP).filter((id) => LEGACY_MODEL_MAP[id] === model)];
}

/**
 * `model`'s entry in an `effortByModel` map: its own, else the first entry stored under a retired id of it, carried as the
 * startup migration does. A file the migration never visits keeps those entries.
 */
export function effortByModelEntry(map: Readonly<Record<string, EffortLevel | null>>, model: string): EffortLevel | null {
  if (Object.hasOwn(map, model)) return map[model] ?? null;
  const retired = Object.keys(map).find((id) => Object.hasOwn(LEGACY_MODEL_MAP, id) && LEGACY_MODEL_MAP[id] === model);
  return retired === undefined ? null : carryRetiredEffort(model, map[retired] ?? null);
}
