import type { Model, Api } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ModelInfo, EffortLevel } from '../../shared/types/settings';
import type { StoredSession } from '../../shared/types/session';
import { DEFAULT_MODELS, DEFAULT_CONTEXT_WINDOW, migrateLegacyModelValue, thinkingDisableApplies } from '../../shared/types/constants';
import { TOOL_ENTER_PLAN_MODE } from '../../shared/tool-names';
import { ACCOUNT_PROVIDER_NAMES } from '../../shared/settings-sections';
import { catalogEntryOfPiModel, modelLabel, MODEL_VENDOR_NAMES, type ModelVendor } from '../../shared/model-vendor';
import { l } from '../l10n';
import { providerLimitsModelsByPlan, WITHHELD_PI_PROVIDERS } from './provider-defs';
import { TEAM_MAIN_PI_TOOL_NAMES } from './tools/team-tools';
import { OPENAI_API_PROVIDER, OPENAI_CODEX_PROVIDER, type OpenAIAuthStatus } from './openai-auth';

export { mapPiToolName, PI_TOOL_NAME_MAP, normalizeToolInput, toolCategory } from './tool-normalization';

/**
 * The small/fast model values (Damocles `DEFAULT_MODELS` entries) for internal LLM sub-calls — a
 * Haiku-class model on Anthropic, GPT-6 Luna on OpenAI. Both resolve through
 * `resolvePiModel` to their canonical provider.
 */
export const PI_SMALL_FAST_ANTHROPIC = 'claude-haiku-5-5';
export const PI_SMALL_FAST_OPENAI = 'gpt-6-luna';

/**
 * Damocles effort levels → pi thinking levels. pi gained a native `max` level in 0.80.6 (above
 * `xhigh`), so `max` now passes through directly. `ultracode` is Damocles' own top tier with no pi
 * analogue, so it maps to pi's highest (`max`). pi clamps per-model (`clampThinkingLevel`), so a model
 * without native `max` support (e.g. Step 5 Preview) degrades gracefully to its top level — never an error.
 */
const EFFORT_TO_PI_THINKING: Record<EffortLevel, ThinkingLevel> = {
  none: 'off',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
  ultracode: 'max',
};

/** Map a Damocles effort level directly to its pi thinking level (clamped per-model by pi at runtime).
 *  Thin accessor over the module-private `EFFORT_TO_PI_THINKING` for the team role resolver. */
export function effortToPiThinking(effort: EffortLevel): ThinkingLevel {
  return EFFORT_TO_PI_THINKING[effort];
}

/**
 * What a resumed conversation's recorded pi thinking `level` sets for `model`: thinking off or on where the model offers
 * the switch, and the first effort the model lists that maps to the level. Anything it leaves out keeps the panel's value.
 */
export function recordedReasoning(
  model: string,
  level: string,
  info: ModelInfo | undefined = DEFAULT_MODELS.find((m) => m.value === model),
): { thinkingDisabled?: boolean; effort?: EffortLevel } {
  const effort = info?.supportedEffortLevels?.find((candidate) => EFFORT_TO_PI_THINKING[candidate] === level);
  return { ...(thinkingDisableApplies(info) ? { thinkingDisabled: level === 'off' } : {}), ...(effort ? { effort } : {}) };
}

/** Resolve a Damocles thinking config to the pi thinking level to apply (clamped per-model by pi). */
export function effortToThinkingLevel(thinking: { thinkingDisabled: boolean; effort: EffortLevel | null }): ThinkingLevel {
  if (thinking.thinkingDisabled) return 'off';
  if (thinking.effort === null) return 'medium';
  return EFFORT_TO_PI_THINKING[thinking.effort];
}

/**
 * pi built-in tools active on the Phase-2 surface. `edit` is deliberately ABSENT — it is replaced by
 * the Damocles custom `Edit` (CC `file_path/old_string/new_string` shape) and excluded via
 * `PI_EXCLUDED_TOOLS`. `grep`/`find`/`ls` MUST be listed explicitly because pi's default active set is
 * only `read/bash/edit/write`.
 */
export const PI_NATIVE_ACTIVE_TOOLS: readonly string[] = ['read', 'bash', 'write', 'grep', 'find', 'ls'];

/** pi built-ins to exclude from the active set (its native `edit` is replaced by the custom `Edit`). */
export const PI_EXCLUDED_TOOLS: readonly string[] = ['edit'];

/**
 * The native web tool names (Phase 7). Re-exported from the web-access module (single source of truth)
 * and added to the active set when `damocles.pi.webSearch.enabled` is on — built per-session like the
 * other module tools, so the live toggle is a next-turn active-set change with no install/reload.
 */
export { WEB_PI_TOOL_NAMES as WEB_TOOLS } from './web-access';

/**
 * Tools REMOVED from the active set while plan mode is active.
 *
 * This list is deliberately an EXCLUSION list, not an inclusion allowlist. An inclusion list makes every
 * new tool subsystem silently invisible while planning until someone remembers to add it — that bug has
 * shipped three times (MCP, memory, browser; see CHANGELOG). Stating what plan mode BLOCKS means a new
 * subsystem is available by default and only a deliberate decision removes it.
 *
 * HOW MUCH THE GATE BACKS THIS UP DEPENDS ON THE TOOL — do not read "defense in depth" as universal:
 *
 *  - Damocles-native writes (`Edit`, `write`) ARE independently enforced: `runPermissionGate` blocks a
 *    non-plan-file Edit/Write whenever `isPlanMode()` is true, whatever this list contains. The shell
 *    (`bash`, `PowerShell`) is deliberately left active: a provably read-only command auto-runs and any
 *    other goes through the normal approval flow, so the model can gather information. The bar for
 *    exclusion is "calling this while planning is always wrong".
 *
 *  - Gateable MODULE tools (memory, compass, browser, team — `GATEABLE_MODULE_NAMES`) are NOT. Their
 *    branch in `runPermissionGate` returns BEFORE the plan-mode branch, so it auto-allows them in every
 *    mode; only a settings deny rule stops one. For these THIS LIST IS THE ONLY PLAN-MODE CONTROL, so an
 *    entry added here is a security decision, not a UX one. Anything added to `GATEABLE_MODULE_NAMES` in
 *    future must be evaluated against that fact rather than assumed to be gate-checked.
 *
 * The browser tools are deliberately left ACTIVE. That is an accepted risk, not an oversight: plan mode
 * already permits side effects outside the workspace (every enabled MCP tool stays available, including
 * mutating ones), so its guarantee is "no Edit/Write outside the plan file and no unapproved shell", not "no
 * side effects anywhere". `BrowserEvaluate`, `BrowserUpload` and `BrowserIntercept` are the sharp edges
 * — arbitrary main-world JS against a live logged-in profile, an arbitrary local path to a remote
 * origin, and interception that reaches every tab of the chat, the human's included. They are governed by the
 * browser master switch (`damocles.browser.enabled`, on by default) and by settings deny rules, not by
 * plan mode. The accepted risk: docs/invariants.md, "Permissions and plan mode".
 */
export const PLAN_MODE_EXCLUDED_TOOLS: readonly string[] = [
  // Already in plan mode — calling it again is a no-op that wastes a turn.
  TOOL_ENTER_PLAN_MODE,
  // `create_team` starts a multi-agent run that writes code; the plan-mode directive has the model
  // assign teams to the slices that need one, to be started AFTER the plan is approved.
  // `get_team_status`/`cancel_team` are harmless on their own, but the whole subsystem is already
  // absent from plan mode and this keeps that behavior. Relaxing it is a separate decision, made on
  // its own merits.
  ...TEAM_MAIN_PI_TOOL_NAMES,
];

/** pi's canonical first-party Anthropic provider (api.anthropic.com), as opposed to gateway/reseller
 * providers (cloudflare-ai-gateway, opencode, bedrock, vertex, openrouter) that carry the same ids. */
const ANTHROPIC_PROVIDER = 'anthropic';

/** Minimal structural view of pi's ModelRuntime used for resolution (keeps this module test-friendly).
 *  `ModelRuntime` satisfies this interface structurally — no adapter. */
export interface ModelLookup {
  getModel(provider: string, modelId: string): Model<Api> | undefined;
  hasConfiguredAuth(providerId: string): boolean;
  /** The pi model ids the provider's stored sign-in lists for the user's plan; undefined when it lists none. */
  planModelIds(provider: string): ReadonlySet<string> | undefined;
  /**
   * Why a model must not run as pi would send it: its provider needs an overlay that does not cover it, or on a remote engine
   * the run's device routes it through a gateway the host cannot serve. A lookup without it refuses every model outside the
   * catalog (`resolvePiModel`).
   */
  routeRefusal?(provider: string, modelId: string): 'uncovered' | undefined;
}

function isOpenAIProvider(provider: string): boolean {
  return provider === OPENAI_API_PROVIDER || provider === OPENAI_CODEX_PROVIDER;
}

/**
 * The Damocles `DEFAULT_MODELS` entry whose display/pricing a given pi model should inherit: its own provider's entry. A
 * provider with catalog entries of its own never borrows another provider's for a model outside them.
 */
function defaultInfoForPiModel(model: Pick<Model<Api>, 'provider' | 'id'>): ModelInfo | undefined {
  const own = catalogEntryOfPiModel(model.provider, model.id);
  if (own !== undefined) return own;
  if (isOpenAIProvider(model.provider)) {
    return DEFAULT_MODELS.find((m) => m.backend === 'openai' && (m.openaiModelId === model.id || m.value === model.id));
  }
  if (DEFAULT_MODELS.some((m) => m.piProvider === model.provider)) return undefined;
  return DEFAULT_MODELS.find((m) => m.backend !== 'openai' && m.value === model.id);
}

/** A pi model's context window, or undefined when pi reports none; pi itself reads a 0 limit as unknown (pi-ai openrouter.js personalizeOpenRouterCatalog). */
export function piContextWindow(model: Pick<Model<Api>, 'contextWindow'> | undefined): number | undefined {
  const window = model?.contextWindow;
  return typeof window === 'number' && window > 0 ? window : undefined;
}

/** Map a pi `Model` to a Damocles `ModelInfo`, reconciling display + pricing from `DEFAULT_MODELS`. */
export function piModelToModelInfo(model: Model<Api>): ModelInfo {
  const info = defaultInfoForPiModel(model);
  if (info) return info;
  return {
    value: model.id,
    displayName: model.name || model.id,
    description: '',
    contextWindow: piContextWindow(model) ?? DEFAULT_CONTEXT_WINDOW,
    ...(isOpenAIProvider(model.provider) ? { backend: 'openai' as const, openaiModelId: model.id } : {}),
  };
}

/** The model list the `sdk` harness serves: Anthropic-only (GPT runs only on pi). */
export function sdkAnthropicModels(): ModelInfo[] {
  return DEFAULT_MODELS.filter((m) => m.backend !== 'openai' && !m.piProvider);
}

/**
 * The model list the `pi` harness serves: the curated Damocles catalog (`DEFAULT_MODELS`), same set
 * the SDK path showed. We deliberately do NOT surface pi's raw `getAvailable()` — that leaks every
 * gateway/reseller provider's duplicate of each model (and even unauthed ones, since pi's auth check
 * is loose), producing a junk dropdown. Resolution maps each curated value to its canonical provider.
 * The user's own models (`PiRuntime.userModelInfos`) follow the catalog.
 */
export function piSupportedModels(userModels: readonly ModelInfo[] = [], catalog: readonly ModelInfo[] = DEFAULT_MODELS): ModelInfo[] {
  return userModels.length === 0 && catalog === DEFAULT_MODELS ? DEFAULT_MODELS : [...catalog, ...userModels];
}

/** A model value outside the catalog split at its first `/` into pi's provider and model id; undefined without one. */
export function splitUserModelValue(value: string): { provider: string; modelId: string } | undefined {
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return undefined;
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

export interface ModelResolution {
  /** Resolved pi model under a supported canonical provider, when the catalog carries it. */
  model?: Model<Api>;
  /** Whether the resolved model's provider has configured auth (ready to use). */
  authed?: boolean;
  /** Set when the value is a GPT model and no configured OpenAI auth path serves it. */
  authRequired?: boolean;
  /** The provider's sign-in lists the models of the user's plan and this one is not among them; `authed` is then false. */
  notInPlan?: boolean;
}

/**
 * Whether the user's plan includes a pi model, read from the provider's own stored sign-in: pi's getModel and setModel
 * ignore the provider's model filter, so pi would adopt and call a model outside the plan. A provider that limits no
 * models by plan, or a sign-in with no list, includes every model.
 */
export function modelInPlan(provider: string, modelId: string, registry: Pick<ModelLookup, 'planModelIds'>): boolean {
  if (!providerLimitsModelsByPlan(provider)) return true;
  const plan = registry.planModelIds(provider);
  return plan === undefined || plan.has(modelId);
}

/**
 * Resolve a Damocles model `value` to a pi `Model` under a SUPPORTED CANONICAL provider — never the
 * gateway/reseller duplicates (cloudflare-ai-gateway, opencode, bedrock, vertex, openrouter) that
 * carry the same ids without the user's auth. GPT values resolve in this order: the preferred API key
 * (`openai`), a ChatGPT grant (`openai`), a legacy Codex grant (`openai-codex`), the API key or the host's own
 * key on a daemon's core (`openai`), else `openai` with `authRequired`. Claude values resolve against the first-party `anthropic` provider.
 */
export function resolvePiModel(
  value: string,
  registry: ModelLookup,
  openai: OpenAIAuthStatus,
  preferApiKey = false,
): ModelResolution {
  const resolution = resolveUnrouted(value, registry, openai, preferApiKey);
  // a catalog model of a provider the run's device routes through a gateway this host cannot serve never runs
  const model = resolution.model;
  if (model && registry.routeRefusal?.(model.provider, model.id) !== undefined) return {};
  return resolution;
}

function resolveUnrouted(value: string, registry: ModelLookup, openai: OpenAIAuthStatus, preferApiKey: boolean): ModelResolution {
  const info = DEFAULT_MODELS.find((m) => m.value === value);

  if (info?.backend === 'openai') {
    const id = info.openaiModelId ?? value;
    const apiModel = registry.getModel(OPENAI_API_PROVIDER, id);
    // The key and ChatGPT both serve `openai`; the runtime key rule picks which of them pi sends.
    if (apiModel && ((preferApiKey && openai.apiKey) || openai.chatgpt)) return { model: apiModel, authed: true };
    const codexModel = openai.codex ? registry.getModel(OPENAI_CODEX_PROVIDER, id) : undefined;
    if (codexModel) return { model: codexModel, authed: true };
    if (apiModel) return openai.apiKey || openai.hostKey ? { model: apiModel, authed: true } : { model: apiModel, authRequired: true };
    return { authRequired: true };
  }

  if (info?.piProvider) {
    const model = registry.getModel(info.piProvider, info.piModelId ?? info.value);
    if (!model) return {};
    if (!modelInPlan(model.provider, model.id, registry)) return { model, authed: false, notInPlan: true };
    return { model, authed: registry.hasConfiguredAuth(model.provider) }; // a key provider with no key saved, StepFun or DeepSeek: authed=false
  }

  const split = info ? undefined : splitUserModelValue(value);
  if (split) {
    if (WITHHELD_PI_PROVIDERS.has(split.provider)) return {};
    const model = registry.getModel(split.provider, split.modelId);
    // a lookup that cannot answer for the overlay refuses, so a missing check never sends a request without its headers
    const refusal = registry.routeRefusal ? registry.routeRefusal(split.provider, split.modelId) : 'uncovered';
    if (!model || refusal !== undefined) return {};
    if (!modelInPlan(model.provider, model.id, registry)) return { model, authed: false, notInPlan: true };
    return { model, authed: registry.hasConfiguredAuth(model.provider) };
  }

  const model = registry.getModel(ANTHROPIC_PROVIDER, value);
  if (!model) return {};
  return { model, authed: registry.hasConfiguredAuth(model.provider) };
}

/**
 * A remote chat's model list: a model whose resolved provider the client holds no credential for while the host has one of
 * its own runs on the host's credential (`credentialSource: 'host'`). Reads presence only, never a key.
 */
export function markCredentialSources(
  models: readonly ModelInfo[],
  registry: ModelLookup,
  openai: OpenAIAuthStatus,
  preferApiKey: boolean,
  clientHasCredential: (providerId: string) => boolean,
  hostHasOwnCredential: (providerId: string) => boolean,
): ModelInfo[] {
  return models.map((info) => {
    const resolution = resolvePiModel(info.value, registry, openai, preferApiKey);
    const provider = resolution.authed ? resolution.model?.provider : undefined;
    return provider !== undefined && !clientHasCredential(provider) && hostHasOwnCredential(provider) ? { ...info, credentialSource: 'host' } : info;
  });
}

/**
 * A remote chat's model list: a model whose provider a host pi package sends (`packageSends`, the credential gate's own
 * predicate) runs only on the host's own credential, whatever the device holds (docs/custom-models.md "Models from installed
 * pi packages"), so without one it says where that credential is set up.
 */
export function markHostCredentialModels(
  models: readonly ModelInfo[],
  registry: ModelLookup,
  openai: OpenAIAuthStatus,
  preferApiKey: boolean,
  packageSends: (providerId: string) => boolean,
  hostHasOwnCredential: (providerId: string) => boolean,
): ModelInfo[] {
  return models.map((info) => {
    if (info.unavailable !== undefined) return info;
    const provider = resolvePiModel(info.value, registry, openai, preferApiKey).model?.provider;
    if (provider === undefined || !packageSends(provider) || hostHasOwnCredential(provider)) return info;
    const text = l('{0} comes from a pi package installed on this host, so it runs only on a credential set up on this host itself, such as the provider\'s environment variable there.', providerDisplayName(info));
    return { ...info, unavailable: { reason: 'host-credential', text } };
  });
}

/**
 * A remote chat's model list: each model pi would send whose provider the run's device routes in a way this host cannot follow
 * for the model's API is marked with `refusal`'s reason, so the picker says why where a send would refuse it.
 */
export function markRouteRefusals(
  models: readonly ModelInfo[],
  registry: ModelLookup,
  openai: OpenAIAuthStatus,
  preferApiKey: boolean,
  refusal: (model: Model<Api>) => Pick<ModelInfo, 'unavailable' | 'unavailableDetail'> | undefined,
): ModelInfo[] {
  const unrouted: ModelLookup = { ...registry, routeRefusal: () => undefined };
  return models.map((info) => {
    if (info.unavailable !== undefined) return info;
    const model = resolveUnrouted(info.value, unrouted, openai, preferApiKey).model;
    const refused = model === undefined ? undefined : refusal(model);
    return refused === undefined ? info : { ...info, ...refused };
  });
}

/**
 * Marks each catalog model whose provider's sign-in lists the user's plan without it. Shown, never hidden, so the
 * picker can say why it cannot be picked.
 */
export function markNotInPlan(models: readonly ModelInfo[], registry: ModelLookup): ModelInfo[] {
  return models.map((info) => {
    const provider = info.piProvider;
    if (provider === undefined || info.unavailable || modelInPlan(provider, info.piModelId ?? info.value, registry)) return info;
    return { ...info, unavailable: { reason: 'not-in-plan', provider } };
  });
}

/**
 * The model value a pi model recorded in a session file names, the inverse of resolvePiModel: its catalog value, else
 * `provider/id` for a provider in `userProviders`; undefined otherwise.
 */
export function modelValueOfPiModel(provider: string, modelId: string, userProviders: ReadonlySet<string> = new Set()): string | undefined {
  const catalog = catalogEntryOfPiModel(provider, modelId)?.value;
  if (catalog !== undefined) return catalog;
  return userProviders.has(provider) ? `${provider}/${modelId}` : undefined;
}

/**
 * The model value a model recorded in a session file continues on: its own catalog value, else the `provider/id` a user
 * model list in `userValues` holds (a built-in provider's extra model), else the successor of the retired value the id
 * names, bare or as `provider/id` (GitHub Copilot's values), only when the recorded provider serves that successor, else
 * a user provider's `provider/id`.
 * `LEGACY_MODEL_MAP` is keyed by catalog value, so a pi id another provider shares never migrates through it.
 */
export function recordedModelValue(
  provider: string,
  modelId: string,
  userProviders: ReadonlySet<string> = new Set(),
  userValues: ReadonlySet<string> = new Set(),
): string | undefined {
  const own = modelValueOfPiModel(provider, modelId);
  if (own !== undefined) return own;
  // a model the user defined under a retired id is theirs, not the retirement's successor
  const defined = `${provider}/${modelId}`;
  if (userValues.has(defined)) return defined;
  for (const retired of [modelId, defined]) {
    const successor = DEFAULT_MODELS.find((info) => info.value === migrateLegacyModelValue(retired));
    if (successor && modelValueOfPiModel(provider, successor.openaiModelId ?? successor.piModelId ?? successor.value) === successor.value) return successor.value;
  }
  return modelValueOfPiModel(provider, modelId, userProviders);
}

/** The model lists `withRecordedModelNames` reads, as `PiRuntime` holds them. */
export interface RecordedModelLists {
  userProviderIds(): ReadonlySet<string>;
  userModelInfos(): readonly ModelInfo[];
  modelInfoFor(value: string): ModelInfo | undefined;
}

/**
 * Each listed session's recorded model with the label the model lists give the model its chat continues on
 * (`recordedModelValue`): a user model's name, a renamed catalog model's included. A row no list names, or every row
 * with no lists, keeps none.
 */
export function withRecordedModelNames(rows: readonly StoredSession[], lists: RecordedModelLists | null): StoredSession[] {
  if (!lists) return [...rows];
  const providers = lists.userProviderIds();
  const values = new Set(lists.userModelInfos().map((info) => info.value));
  return rows.map((row) => {
    if (!row.model) return row;
    const value = recordedModelValue(row.model.provider, row.model.id, providers, values);
    const info = value === undefined ? undefined : lists.modelInfoFor(value);
    return info ? { ...row, model: { ...row.model, name: modelLabel(info) } } : row;
  });
}

/** The human-readable provider name for an unauthed sign-in toast. */
export function providerDisplayName(info?: ModelInfo): string {
  if (info?.origin) return info.origin.providerName;
  if (info?.piProvider) return ACCOUNT_PROVIDER_NAMES[info.piProvider];
  return info?.backend === 'openai' ? 'OpenAI' : 'Anthropic';
}

/**
 * Whether an effort badge applies to a session's pi model: a reasoning model, unless its catalog entry offers no effort
 * or pi's own compat says it takes none (`supportsReasoningEffort: false`: pi sends such a model no level, so a badge
 * would name one it never ran at). No model, no badge.
 */
export function effortBadgeApplies(model: Pick<Model<Api>, 'provider' | 'id' | 'reasoning' | 'compat'> | undefined): boolean {
  if (model?.reasoning !== true || defaultInfoForPiModel(model)?.supportsEffort === false) return false;
  const compat = model.compat;
  return !(compat !== undefined && 'supportsReasoningEffort' in compat && compat.supportsReasoningEffort === false);
}

/** `model` without its Anthropic server-side fallback list, or `model` itself when it has none. */
export function withoutServerSideFallback<M extends Model<Api>>(model: M): M {
  const compat = model.compat as { allowedFallbackModels?: unknown } | undefined;
  if (compat?.allowedFallbackModels === undefined) return model;
  const kept: Record<string, unknown> = { ...compat };
  delete kept['allowedFallbackModels'];
  return { ...model, compat: kept as M['compat'] };
}

/**
 * Sends every request of `runtime` without the model's server-side fallback list, which pi-ai turns into Anthropic's
 * `fallbacks` (`api/anthropic-messages.js:1136-1139` in pi-ai 1.10.0): a request the provider's classifiers refuse ends as a refusal, never as
 * another model's answer. Sessions, the cache warmer, compaction and sub-calls all request through these two methods,
 * and `complete` and `completeSimple` call them.
 */
export function stripServerSideFallbacks(runtime: ModelRuntime): void {
  const stream = runtime.stream.bind(runtime);
  const streamSimple = runtime.streamSimple.bind(runtime);
  runtime.stream = ((model, context, options) => stream(withoutServerSideFallback(model), context, options)) as ModelRuntime['stream'];
  runtime.streamSimple = (model, context, options) => streamSimple(withoutServerSideFallback(model), context, options);
}

// A lower-case id that names a Claude model itself, vendor prefix included, never one distilled from it (`qwen3.5-27b-claude-4.6-opus-distilled`).
const CLAUDE_ID = /(?:^|[/.])(?:databricks-|anthropic--|anthropic:)?claude-/;
// `claude-3-5-sonnet` and `claude-4.6-opus` name the version first.
const VERSION_FIRST_CLAUDE = /claude-(\d[\d.-]*)-(opus|sonnet|haiku|fable|mythos)/;
// Two digits from 30 up are a compact major and minor (`opus-45` is 4.5), so `opus-10` stays a major version. The last lookahead
// tells the minor version of `5-6` from the date of `5-20260601` and the size of `5-1m`.
const CLAUDE_VERSION = /claude-(opus|sonnet|haiku|fable|mythos)-?(?:([3-9])(\d)(?!\d)|(\d+|latest|preview)(?:[.-](\d{1,2})(?![\da-z]))?)/;
// The providers whose transport takes a change as a later message: pi's catalog sets all three `supportsMidConvo*` flags only on their Claude entries.
const LATER_CHANGE_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'github-copilot']);
const ANTHROPIC_API_HOST = 'api.anthropic.com';

/**
 * The closed lists the Claude model `id`, in lower case, is on, so an unknown or later model is on none. 5.6 compares as 506, 5.0
 * is 5, and an id that names no version compares as NaN, which is below no version.
 */
function claudeLimits(id: string): Record<'budgetOnly' | 'switchable' | 'fixedPrompt' | 'fixedEffort', boolean> {
  const [, family, compactMajor, compactMinor, major = compactMajor, minor = compactMinor] = CLAUDE_VERSION.exec(id.replace(VERSION_FIRST_CLAUDE, 'claude-$2-$1')) ?? [];
  const minorVersion = Number(minor ?? 0);
  const version = Number(major) * 100 + minorVersion;
  const name = `${family} ${major}${minorVersion === 0 ? '' : `.${minorVersion}`}`;
  const fixedPrompt = version < 408 || ['sonnet 5', 'mythos preview'].includes(name);
  return {
    budgetOnly: version < 406,
    switchable: version < 500 || ['opus 5', 'sonnet 5', 'haiku 5.5', 'haiku latest'].includes(name),
    fixedPrompt,
    fixedEffort: fixedPrompt || ['opus 4.8', 'fable 5', 'mythos 5'].includes(name),
  };
}

/**
 * `model` with what a Claude model's entry leaves out: adaptive thinking, `off: null` when it cannot turn thinking off, and
 * prompt, tool and effort changes sent as later messages, since newer models refuse their own thinking blocks once anything
 * before them changed; `model` itself when nothing is missing.
 */
export function withClaudeDefaults<M extends Model<Api>>(model: M): M {
  const id = model.id.toLowerCase();
  if (model.api !== 'anthropic-messages' || !CLAUDE_ID.test(id)) return model;
  const compat: Record<string, unknown> = { ...model.compat };
  const { budgetOnly, switchable, fixedPrompt, fixedEffort } = claudeLimits(id);
  const laterChanges = LATER_CHANGE_PROVIDERS.has(model.provider) || URL.parse(model.baseUrl)?.host === ANTHROPIC_API_HOST;
  const takes = {
    forceAdaptiveThinking: model.reasoning && !budgetOnly,
    supportsMidConvoSystemMessages: laterChanges && !fixedPrompt,
    supportsMidConvoToolChanges: laterChanges && !fixedPrompt && compat['supportsMidConvoSystemMessages'] !== false,
    // pi sends adaptive thinking for this flag whatever `reasoning` and `forceAdaptiveThinking` say
    supportsMidConvoEffort: laterChanges && !fixedEffort && model.reasoning && compat['forceAdaptiveThinking'] !== false,
  };
  const missing = Object.entries(takes).filter(([flag, taken]) => taken && compat[flag] === undefined);
  const alwaysOn = model.reasoning && model.thinkingLevelMap?.off === undefined && !switchable;
  if (missing.length === 0 && !alwaysOn) return model;
  return {
    ...model,
    ...(missing.length > 0 ? { compat: { ...compat, ...Object.fromEntries(missing) } as M['compat'] } : {}),
    ...(alwaysOn ? { thinkingLevelMap: { ...model.thinkingLevelMap, off: null } } : {}),
  };
}

/**
 * Every chat model `runtime` returns carries `withClaudeDefaults`, so the pickers, pi's level clamp and the request
 * agree; its requests apply it too, for a model that came from no read. docs/invariants.md "Agent auth store".
 */
export function applyClaudeDefaults(runtime: ModelRuntime): void {
  const { getModel, getPhysicalModel, getModels, getAvailable, getAvailableSnapshot, stream, streamSimple } = runtime;
  const one = (model: Model<Api> | undefined): Model<Api> | undefined => model && withClaudeDefaults(model);
  const all = (models: readonly Model<Api>[]): Model<Api>[] => models.map((model) => withClaudeDefaults(model));
  runtime.getModel = (...args) => one(getModel.apply(runtime, args));
  runtime.getPhysicalModel = (...args) => one(getPhysicalModel.apply(runtime, args));
  runtime.getModels = (...args) => all(getModels.apply(runtime, args));
  runtime.getAvailable = async (...args) => all(await getAvailable.apply(runtime, args));
  runtime.getAvailableSnapshot = () => all(getAvailableSnapshot.call(runtime));
  runtime.stream = ((model, context, options) => stream.call(runtime, withClaudeDefaults(model), context, options)) as ModelRuntime['stream'];
  runtime.streamSimple = (model, context, options) => streamSimple.call(runtime, withClaudeDefaults(model), context, options);
}

/** A pi provider's display name: the vendor's name for a provider the catalog or Accounts knows, else its pi id. */
function providerNameOf(provider: string): string {
  if (isOpenAIProvider(provider)) return 'OpenAI';
  return Object.hasOwn(MODEL_VENDOR_NAMES, provider) ? MODEL_VENDOR_NAMES[provider as ModelVendor] : provider;
}

/** The names a model refusal shows: the provider's display name and the model's catalog label (`modelLabel`). */
export function refusalNames(model: Model<Api>): { provider: string; model: string } {
  return { provider: providerNameOf(model.provider), model: modelLabel(piModelToModelInfo(model)) };
}

/** The one wording of a refusal of a model outside the user's plan in an agent or resolver error, which stays English. */
export function notInPlanClause(model: Model<Api>): string {
  const names = refusalNames(model);
  return `your ${names.provider} plan does not include ${names.model}`;
}

/**
 * Whether the active model's credential is dollar-metered (so `maxBudgetUsd` enforcement applies), as
 * opposed to a flat subscription with no per-call dollar cost. piProvider models (StepFun, DeepSeek,
 * MiniMax, xAI, Kimi Code, Meta, GitHub Copilot) report their provider id as `apiKeySource`, not a first-party label, so they're
 * classified from the catalog: metered unless `flatFee` (StepFun, Kimi Code, GitHub Copilot). The provider comes first and is not read
 * here: `account-billing.ts` `dollarBilled` answers true for one in `tokenBilledProviders` (a GitHub Copilot account GitHub
 * bills by tokens), and false for a provider that bills flat with every credential, whatever the info carries,
 * and for one in `flatFeeKeyProviders` (a MiniMax Token Plan key). First-party models
 * fall back to the credential label.
 */
export function isDollarBilled(info: ModelInfo | undefined, apiKeySource: string): boolean {
  if (info?.origin) return info.pricing === 'priced';
  if (info?.piProvider) return !info.flatFee;
  return apiKeySource === 'apikey' || apiKeySource === 'extra' || apiKeySource === 'openai-api-key';
}
