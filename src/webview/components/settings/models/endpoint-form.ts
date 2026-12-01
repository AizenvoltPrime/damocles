import type { EffortLevel } from '@shared/types/settings';
import type { EndpointLocation, FetchedModel, ToolCallingReport, UserModelDefinitionModel, UserModelDraftModel, UserModelHeaderDraft, UserModelHeaderView, UserModelProvider, UserModelRowModel } from '@shared/user-models';

/** pi's thinking levels, the keys of a definition's `thinkingLevelMap`. */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

export const PRICE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
export type PriceField = (typeof PRICE_FIELDS)[number];

// The OpenAI Chat Completions flags the design's Compatibility group offers; another API lists only the flags its definition sets.
export const OPENAI_COMPLETIONS_FLAGS = ['supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming', 'supportsStore', 'requiresToolResultName', 'requiresThinkingAsText'] as const;

/** A header row of the form; `stored` marks a secret whose value core keeps and never sends. */
export interface FormHeader {
  key: number;
  name: string;
  secret: boolean;
  value: string;
  stored: boolean;
}

/** A type="number" input's v-model value: Vue's vModelText casts what the user types to a number, and keeps '' and unparsable text as strings. */
export type NumberInput = string | number;

/** The input's text as typed, '' when empty. */
export const inputText = (value: NumberInput): string => String(value).trim();

/** A model of the form, its inputs as typed; `base` keeps the definition's fields the form does not edit. */
export interface FormModel {
  key: number;
  base: UserModelDefinitionModel;
  /** The saved model's id as core listed it; absent for one the form added. */
  originalId?: string | undefined;
  /** Core's host and port of the model's own address at another origin, where no stored key goes. */
  ownAddress?: string | undefined;
  id: string;
  name: string;
  contextWindow: NumberInput;
  maxTokens: NumberInput;
  reasoning: boolean;
  image: boolean;
  price: Record<PriceField, NumberInput>;
  levelMap: Record<PiThinkingLevel, string>;
  temperature: NumberInput;
  topP: NumberInput;
  headers: FormHeader[];
  compat: Record<string, unknown>;
  /** Core's EffortLevel set for a saved model; empty for one not saved yet. */
  effortLevels: EffortLevel[];
  toolCalling?: ToolCallingReport | undefined;
  open: boolean;
  advancedOpen: boolean;
  arrived: boolean;
}

let keys = 0;
export const nextKey = (): number => ++keys;

const numberText = (value: unknown): string => (typeof value === 'number' ? String(value) : '');

export function headerFromView(view: UserModelHeaderView): FormHeader {
  return view.secret
    ? { key: nextKey(), name: view.name, secret: true, value: '', stored: view.stored }
    : { key: nextKey(), name: view.name, secret: false, value: view.value, stored: false };
}

export function formModel(definition: UserModelDefinitionModel, extra: { effortLevels?: EffortLevel[]; toolCalling?: ToolCallingReport | undefined; open?: boolean; arrived?: boolean } = {}): FormModel {
  const map = definition.thinkingLevelMap ?? {};
  const sampling = definition.samplingParams ?? {};
  return {
    key: nextKey(),
    base: definition,
    id: definition.id,
    name: definition.name ?? '',
    contextWindow: numberText(definition.contextWindow),
    maxTokens: numberText(definition.maxTokens),
    reasoning: definition.reasoning === true,
    image: definition.input?.includes('image') === true,
    price: Object.fromEntries(PRICE_FIELDS.map((field) => [field, numberText(definition.cost?.[field])])) as Record<PriceField, string>,
    levelMap: Object.fromEntries(PI_THINKING_LEVELS.map((level) => [level, typeof map[level] === 'string' ? map[level] : ''])) as Record<PiThinkingLevel, string>,
    temperature: numberText(sampling['temperature']),
    topP: numberText(sampling['top_p']),
    headers: Object.entries(definition.headers ?? {}).map(([name, value]) => ({ key: nextKey(), name, secret: false, value, stored: false })),
    compat: { ...(definition.compat ?? {}) },
    effortLevels: extra.effortLevels ?? [],
    toolCalling: extra.toolCalling,
    open: extra.open ?? false,
    advancedOpen: false,
    arrived: extra.arrived ?? false,
  };
}

export function formModelOfRow(row: UserModelRowModel): FormModel {
  return { ...formModel(row.definition, { effortLevels: row.effortLevels, toolCalling: row.toolCalling }), originalId: row.id, ownAddress: row.ownAddress };
}

/** A fetched model as the form adds it: only what the server reported. */
export function formModelOfFetched(fetched: FetchedModel): FormModel {
  const caps = fetched.capabilities;
  return formModel({
    id: fetched.id,
    ...(fetched.contextWindow !== undefined ? { contextWindow: fetched.contextWindow } : {}),
    ...(fetched.maxTokens !== undefined ? { maxTokens: fetched.maxTokens } : {}),
    ...(caps?.thinking ? { reasoning: true } : {}),
    ...(caps?.vision ? { input: ['text', 'image'] as ('text' | 'image')[] } : {}),
  }, { toolCalling: caps === undefined ? undefined : caps.tools ? 'yes' : 'no', arrived: true });
}

// The inputs are type="number", so the browser has refused anything that is not a number before this runs.
const parsedNumber = (value: NumberInput): number | undefined => (inputText(value) === '' ? undefined : Number(value));

function withField<T extends object, K extends string, V>(target: T, key: K, value: V | undefined): T {
  const next: Record<string, unknown> = { ...(target as Record<string, unknown>) };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next as T;
}

/** The pi definition a form model saves: the edited fields over the ones the form never shows. */
export function definitionOf(model: FormModel): UserModelDefinitionModel {
  let definition: UserModelDefinitionModel = { ...model.base, id: model.id.trim() };
  definition = withField(definition, 'name', model.name.trim() === '' ? undefined : model.name.trim());
  definition = withField(definition, 'contextWindow', parsedNumber(model.contextWindow));
  definition = withField(definition, 'maxTokens', parsedNumber(model.maxTokens));
  definition = withField(definition, 'reasoning', model.reasoning ? true : model.base.reasoning === undefined ? undefined : false);
  const hadInput = model.base.input !== undefined;
  definition = withField(definition, 'input', model.image ? ['text', 'image'] : hadInput ? ['text'] : undefined);

  const priced = PRICE_FIELDS.some((field) => inputText(model.price[field]) !== '');
  definition = withField(definition, 'cost', priced
    ? { ...model.base.cost, ...Object.fromEntries(PRICE_FIELDS.map((field) => [field, parsedNumber(model.price[field]) ?? 0])) } as UserModelDefinitionModel['cost']
    : undefined);

  // A level the file maps to null (unsupported) shows as empty and stays null until a value is typed.
  const map: Partial<Record<PiThinkingLevel, string | null>> = {};
  for (const level of PI_THINKING_LEVELS) {
    const typed = model.levelMap[level].trim();
    if (typed !== '') map[level] = typed;
    else if (model.base.thinkingLevelMap?.[level] === null) map[level] = null;
  }
  definition = withField(definition, 'thinkingLevelMap', Object.keys(map).length > 0 ? map : undefined);

  let sampling: Record<string, unknown> = { ...model.base.samplingParams };
  sampling = withField(sampling, 'temperature', parsedNumber(model.temperature));
  sampling = withField(sampling, 'top_p', parsedNumber(model.topP));
  definition = withField(definition, 'samplingParams', Object.keys(sampling).length > 0 ? sampling : undefined);

  const headers = Object.fromEntries(model.headers.filter((header) => header.name.trim() !== '').map((header) => [header.name.trim(), header.value]));
  definition = withField(definition, 'headers', Object.keys(headers).length > 0 ? headers : undefined);
  definition = withField(definition, 'compat', Object.keys(model.compat).length > 0 ? model.compat : undefined);
  return definition;
}

/** A model as a provider save sends it: its definition and the saved model it was loaded from. */
export function draftModelOf(model: FormModel): UserModelDraftModel {
  return { ...definitionOf(model), ...(model.originalId !== undefined ? { originalId: model.originalId } : {}) };
}

/** Where the saved provider's key comes from, as core reports it (`UserModelProvider.apiKey`). */
export type KeySource = UserModelProvider['apiKey'];

const originOf = (url: string): string => (URL.canParse(url) ? new URL(url).origin : url);

/** Whether two addresses share the origin core binds stored secrets to; an address that does not parse compares as written. */
export function sameOrigin(a: string, b: string): boolean {
  return originOf(a) === originOf(b);
}

/** Whether two Locations name the same machine, which core binds stored secrets to along with the origin. */
export function sameLocation(a: EndpointLocation, b: EndpointLocation): boolean {
  return a.kind === b.kind && (a.kind !== 'host' || (b.kind === 'host' && a.hostId === b.hostId));
}

/**
 * What the key field shows: `moved` is a stored key core drops at another origin or Location, `missing` a saved provider that
 * needs a key and has none, `cleared` the user's No key needed.
 */
export type KeyState = KeySource | 'moved' | 'missing' | 'cleared';

export function keyStateOf(saved: Pick<UserModelProvider, 'apiKey' | 'keyless'> | undefined, cleared: boolean, secretsKept: boolean): KeyState {
  if (saved === undefined) return 'none';
  if (cleared) return 'cleared';
  if (saved.apiKey === 'stored') return secretsKept ? 'stored' : 'moved';
  return saved.apiKey === 'none' && !saved.keyless ? 'missing' : saved.apiKey;
}

/** Write-only: undefined keeps the stored key, null clears it, text replaces it. */
export function draftKeyOf(typed: string, cleared: boolean): string | null | undefined {
  if (typed.trim() !== '') return typed.trim();
  return cleared ? null : undefined;
}

/** No key needed only by choice: a key that is needed and not typed leaves the provider not set up. */
export function keylessOf(draftKey: string | null | undefined, state: KeyState): boolean {
  return draftKey === undefined ? state === 'none' : draftKey === null;
}

/** The provider headers a save or a probe sends: a secret left empty sends no value, so core keeps a stored one or asks for one. */
export function headerDrafts(headers: readonly FormHeader[]): UserModelHeaderDraft[] {
  return headers.map((header) => (header.secret
    ? { name: header.name.trim(), secret: true, ...(header.value !== '' ? { value: header.value } : {}) }
    : { name: header.name.trim(), secret: false, value: header.value }));
}
