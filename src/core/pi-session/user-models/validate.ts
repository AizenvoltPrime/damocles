import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { parse as parseJsonc, parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser/lib/esm/main.js';
import type { LocalizedText } from '../../../shared/localized-text';
import {
  USER_MODEL_BOUNDS,
  USER_MODEL_PROVIDER_ID,
  baseUrlRefusal,
  type UserModelFieldError,
  type UserModelProviderDraft,
  type UserModelsFileError,
  type UserModelsTextProblem,
} from '../../../shared/user-models';
import { stripBom } from '../../config/bom';
import { l, verbatim } from '../../l10n';
import { readFile } from '../../resource-fs';
import { escapeControlText, escapeErrorText, hasControlOrBidi } from './endpoint-executor';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** pi's shipped models.json schema, relative to the package root Damocles ships pi in. */
export const MODELS_SCHEMA_PATH = ['node_modules', '@earendil-works', 'pi-coding-agent', 'schemas', 'models.schema.json'] as const;

export interface SchemaIssue {
  /** The instance path, one segment per object key or array index. */
  path: (string | number)[];
  keyword: string;
  /** The property a `required` issue names. */
  missing?: string;
  /** What a `type`, `const` or `enum` issue allows. */
  allowed?: string;
}

export type SchemaCheck = (value: unknown) => SchemaIssue[];

export interface ModelsRules {
  /** Every chat API pi registers. */
  chatApis: readonly string[];
  schema: SchemaCheck;
  /** The sidecar's entries decide the single-API rule and the secret header cap; a provider absent there is hand-written. */
  sidecar: { readonly providers: Readonly<Record<string, RulesEntry>> };
}

/** What the rules read of a sidecar entry; `location.kind` is `unknown` for one a newer Damocles wrote. */
export interface RulesEntry {
  readonly secretHeaderNames: readonly string[];
  readonly location: { readonly kind: string };
  readonly baseUrlAtWrite: string;
}

export type ModelsJson = { providers: Record<string, Record<string, unknown>> } & Record<string, unknown>;

export type ModelsValidation =
  | { ok: true; config: ModelsJson; snapshotText: string }
  | { ok: false; fileError: UserModelsFileError; providerErrors: ReadonlyMap<string, LocalizedText>; issuePath: (string | number)[] };

/** The empty config pi loads when no provider is defined. */
export const EMPTY_MODELS_CONFIG: ModelsJson = { providers: {} };

/** pi parses the snapshot with JSON.parse after stripping `//` comments only, so the snapshot is always plain JSON. */
export function snapshotTextOf(config: ModelsJson): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Compiles pi's shipped schema (draft 2020-12), read from inside the package through resource-fs. */
export async function loadModelsSchema(resourceRoot: string): Promise<SchemaCheck> {
  const schema: unknown = JSON.parse(await readFile(path.join(resourceRoot, ...MODELS_SCHEMA_PATH), 'utf8'));
  return compileModelsSchema(schema);
}

export function compileModelsSchema(schema: unknown): SchemaCheck {
  // strict: false also turns strictNumbers off, which would let Infinity pass `type: number`
  const ajv = new Ajv2020({ strict: false, strictNumbers: true, allErrors: true });
  const check = ajv.compile(schema as object);
  return (value) => {
    if (check(value)) return [];
    return (check.errors ?? []).map((error): SchemaIssue => {
      const segments = error.instancePath === '' ? [] : error.instancePath.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
      const params = error.params as { missingProperty?: unknown; type?: unknown; allowedValue?: unknown; allowedValues?: unknown };
      const allowed = typeof params.type === 'string' ? params.type
        : params.allowedValue !== undefined ? JSON.stringify(params.allowedValue)
          : Array.isArray(params.allowedValues) ? params.allowedValues.map((v) => JSON.stringify(v)).join(', ')
            : undefined;
      return {
        path: segments,
        keyword: error.keyword,
        ...(typeof params.missingProperty === 'string' ? { missing: params.missingProperty } : {}),
        ...(allowed !== undefined ? { allowed } : {}),
      };
    });
  };
}

/** Line and column (both from 1) of `offset` in `text`. */
function lineColumnOf(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

function fileErrorAt(text: string, offset: number, message: LocalizedText): UserModelsFileError {
  const { line, column } = lineColumnOf(text, offset);
  return { line, column, message, detail: l('Line {0}, column {1}: {2}', line, column, message) };
}

// jsonc-parser's ParseErrorCode values.
function parseErrorMessage(error: ParseError): LocalizedText {
  switch (error.error) {
    case 1: return l('Unexpected character.');
    case 2: return l('Invalid number.');
    case 3: return l('Expected a property name in double quotes.');
    case 4: return l('Expected a value.');
    case 5: return l('Expected a colon.');
    case 6:
    case 7: return l('Expected a comma or a closing brace.');
    case 8: return l('Expected a comma or a closing bracket.');
    case 9: return l('Expected the end of the file.');
    case 10: return l('Invalid comment.');
    case 11: return l('A comment is not closed.');
    case 12: return l('A string is not closed.');
    case 13: return l('A number is not complete.');
    case 14: return l('Invalid Unicode escape.');
    case 15: return l('Invalid escape character.');
    default: return l('Invalid character in a string.');
  }
}

function typeName(type: string): LocalizedText {
  switch (type) {
    case 'string': return l('a string');
    case 'number': return l('a number');
    case 'integer': return l('a whole number');
    case 'boolean': return l('true or false');
    case 'array': return l('a list');
    case 'object': return l('an object');
    default: return verbatim(type);
  }
}

function schemaIssueMessage(issue: SchemaIssue): LocalizedText {
  // a key of the file is shown in the banner, so its control and bidi characters are escaped
  const name = escapeErrorText(issue.keyword === 'required' && issue.missing !== undefined ? issue.missing : String(issue.path.at(-1) ?? 'models.json'));
  switch (issue.keyword) {
    case 'required': return l('"{0}" is required.', name);
    case 'type': return l('"{0}" must be {1}.', name, typeName(issue.allowed ?? ''));
    case 'minLength': return l('"{0}" must not be empty.', name);
    case 'const':
    case 'enum': return l('"{0}" must be {1}.', name, issue.allowed ?? '');
    default: return l('"{0}" is not valid.', name);
  }
}

/** The tree node at `segments`, else the deepest node on the way there. */
function nodeAt(root: JsonNode | undefined, segments: readonly (string | number)[]): JsonNode | undefined {
  let node = root;
  for (const segment of segments) {
    if (!node) return undefined;
    let next: JsonNode | undefined;
    if (node.type === 'object') {
      const property = node.children?.find((child) => child.children?.[0]?.value === String(segment));
      next = property?.children?.[1];
    } else if (node.type === 'array') {
      next = node.children?.[Number(segment)];
    }
    if (!next) return node;
    node = next;
  }
  return node;
}

/** The provider an instance path lies under, if any. */
function providerOfPath(segments: readonly (string | number)[]): string | undefined {
  return segments[0] === 'providers' && segments.length > 1 ? String(segments[1]) : undefined;
}

interface RuleIssue {
  path: (string | number)[];
  message: LocalizedText;
}

function apiListText(chatApis: readonly string[]): string {
  return chatApis.join(', ');
}

/** Damocles' own rules over a schema-valid config: `api` is a chat API pi registers; secret headers and a Location bind one API. */
function ruleIssues(config: ModelsJson, rules: ModelsRules): RuleIssue[] {
  const issues: RuleIssue[] = [];
  const apis = new Set(rules.chatApis);
  for (const [id, provider] of Object.entries(config.providers)) {
    // ajv's `^.*$` key pattern has no `s` flag, so a key holding a line break escapes the schema's provider check
    if (!isRecord(provider)) {
      issues.push({ path: ['providers', id], message: l('"{0}" must be {1}.', escapeErrorText(id), typeName('object')) });
      continue;
    }
    // a lone surrogate has no URI encoding, which the secret store keys of the id need (userModelSecretKey)
    if (/\p{Cs}/u.test(id)) {
      issues.push({ path: ['providers', id], message: l('A provider id holds a character that is not valid text.') });
      continue;
    }
    const providerApi = typeof provider['api'] === 'string' ? provider['api'] : undefined;
    if (providerApi !== undefined && !apis.has(providerApi)) {
      issues.push({ path: ['providers', id, 'api'], message: l('"api" must be one of {0}.', apiListText(rules.chatApis)) });
    }
    const models = Array.isArray(provider['models']) ? (provider['models'] as unknown[]).filter(isRecord) : [];
    models.forEach((model, index) => {
      const api = model['api'];
      if (typeof api === 'string' && !apis.has(api)) {
        issues.push({ path: ['providers', id, 'models', index, 'api'], message: l('"api" must be one of {0}.', apiListText(rules.chatApis)) });
      }
    });
    const entry = Object.hasOwn(rules.sidecar.providers, id) ? rules.sidecar.providers[id]! : undefined;
    const secretHeaders = entry?.secretHeaderNames.length ?? 0;
    if (secretHeaders > USER_MODEL_BOUNDS.secretHeaders) {
      issues.push({ path: ['providers', id], message: l('A provider can have at most 16 secret headers.') });
    }
    // a stale entry reads as Direct, and a Location a newer Damocles wrote runs nowhere here, so neither binds one API
    const located = entry !== undefined && entry.location.kind !== 'direct' && entry.location.kind !== 'unknown' && provider['baseUrl'] === entry.baseUrlAtWrite;
    if (secretHeaders > 0 || located) {
      const effective = new Set(models.map((model) => (typeof model['api'] === 'string' ? model['api'] : providerApi)));
      if (models.length > 0 && (effective.size !== 1 || effective.has(undefined))) {
        issues.push({ path: ['providers', id, 'models'], message: l('Models of one provider must share one API when it has a location or secret headers.') });
      }
    }
  }
  return issues;
}

type TextCheck =
  | { kind: 'parse'; text: string; errors: ParseError[] }
  | { kind: 'empty' }
  | { kind: 'loaded'; text: string; loaded: unknown; snapshotText: string; issues: RuleIssue[] };

function checkModelsText(rawText: string, rules: ModelsRules): TextCheck {
  const text = stripBom(rawText);
  const parseErrors: ParseError[] = [];
  const value: unknown = parseJsonc(text, parseErrors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true });
  if (parseErrors.length > 0) return { kind: 'parse', text, errors: parseErrors };
  // a file holding only whitespace or comments defines nothing, which the snapshot writes as the empty config pi loads
  if (value === undefined) return { kind: 'empty' };
  // every check reads what pi will load: 1e999 parses to Infinity, which the snapshot writes as null, and a `__proto__` key is dropped
  const snapshotText = `${JSON.stringify(value, null, 2)}\n`;
  const loaded: unknown = JSON.parse(snapshotText);
  const located: RuleIssue[] = rules.schema(loaded).map((issue) => ({ path: issue.path, message: schemaIssueMessage(issue) }));
  // ajv reports an anyOf's branches; the deepest issue names the field the user got wrong
  located.sort((a, b) => b.path.length - a.path.length);
  const issues = located.length > 0 ? located : ruleIssues(loaded as ModelsJson, rules);
  return { kind: 'loaded', text, loaded, snapshotText, issues };
}

/**
 * Validates models.json text as pi would load it, plus Damocles' rules. The text may carry a BOM, `//` and block comments and
 * trailing commas, all of which pi's own reader or the snapshot conversion accepts.
 */
export function validateModelsText(rawText: string, rules: ModelsRules): ModelsValidation {
  const check = checkModelsText(rawText, rules);
  if (check.kind === 'parse') {
    const first = check.errors[0]!;
    return { ok: false, fileError: fileErrorAt(check.text, first.offset, parseErrorMessage(first)), providerErrors: new Map(), issuePath: [] };
  }
  if (check.kind === 'empty') return { ok: true, config: EMPTY_MODELS_CONFIG, snapshotText: snapshotTextOf(EMPTY_MODELS_CONFIG) };
  const first = check.issues[0];
  if (!first) return { ok: true, config: check.loaded as ModelsJson, snapshotText: check.snapshotText };
  const providerErrors = new Map<string, LocalizedText>();
  for (const issue of check.issues) {
    const provider = providerOfPath(issue.path);
    if (provider !== undefined && !providerErrors.has(provider)) providerErrors.set(provider, issue.message);
  }
  const node = nodeAt(parseTree(check.text, [], { allowTrailingComma: true, disallowComments: false }), first.path);
  return { ok: false, fileError: fileErrorAt(check.text, node?.offset ?? 0, first.message), providerErrors, issuePath: first.path };
}

/** Every model entry of every provider in a loaded config. */
function modelCountOf(config: unknown): number {
  if (!isRecord(config) || !isRecord(config['providers'])) return 0;
  return Object.values(config['providers']).reduce<number>((sum, provider) => sum + (isRecord(provider) && Array.isArray(provider['models']) ? provider['models'].length : 0), 0);
}

/** The raw editor's problems, from the checks `validateModelsText` runs, one per field in file order, and the models the text defines. */
export function modelsTextProblems(rawText: string, rules: ModelsRules): { problems: UserModelsTextProblem[]; modelCount: number } {
  const check = checkModelsText(rawText, rules);
  if (check.kind === 'empty') return { problems: [], modelCount: 0 };
  if (check.kind === 'parse') {
    return { problems: check.errors.map((error) => ({ ...lineColumnOf(check.text, error.offset), message: parseErrorMessage(error) })), modelCount: 0 };
  }
  const tree = parseTree(check.text, [], { allowTrailingComma: true, disallowComments: false });
  const seen = new Set<string>();
  const located: { offset: number; problem: UserModelsTextProblem }[] = [];
  for (const issue of check.issues) {
    const key = JSON.stringify(issue.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const offset = nodeAt(tree, issue.path)?.offset ?? 0;
    located.push({ offset, problem: { ...lineColumnOf(check.text, offset), message: issue.message } });
  }
  located.sort((a, b) => a.offset - b.offset);
  return { problems: located.map((entry) => entry.problem), modelCount: modelCountOf(check.loaded) };
}

export { baseUrlRefusal };

// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export interface DraftContext {
  chatApis: readonly string[];
  /** The display name of whatever already holds `id` (a built-in, an extension or a definition), for a new endpoint. */
  idOwner: (id: string) => string | undefined;
  /** Whether a definition with this id exists; an edit of an id that does not is refused. */
  exists: (id: string) => boolean;
  /** Whether a stored value exists for this secret header, which a draft may keep without resending. */
  secretHeaderStored: (name: string) => boolean;
}

/** Field errors of a Settings save, before anything is written. */
export function validateProviderDraft(draft: UserModelProviderDraft, context: DraftContext): UserModelFieldError[] {
  const errors: UserModelFieldError[] = [];
  if (draft.isNew) {
    if (!USER_MODEL_PROVIDER_ID.test(draft.id)) {
      errors.push({ field: 'id', message: l('Use lowercase letters, digits, ".", "_" and "-", starting with a letter or digit, at most 64 characters.') });
    } else {
      const owner = context.idOwner(draft.id);
      if (owner !== undefined) errors.push({ field: 'id', message: l('This id is already used by {0}.', escapeControlText(owner)) });
    }
  } else if (!context.exists(draft.id)) {
    errors.push({ field: 'id', message: l('This provider is no longer in models.json.') });
  }
  if (draft.name.trim() === '') errors.push({ field: 'name', message: l('Enter a display name.') });
  const urlRefusal = baseUrlRefusal(draft.baseUrl);
  if (urlRefusal) errors.push({ field: 'baseUrl', message: urlRefusal });
  if (!context.chatApis.includes(draft.api)) errors.push({ field: 'api', message: l('"api" must be one of {0}.', apiListText(context.chatApis)) });

  const seenHeaders = new Set<string>();
  let secretHeaders = 0;
  draft.headers.forEach((header, index) => {
    const lower = header.name.toLowerCase();
    if (!HEADER_NAME.test(header.name)) errors.push({ field: `headers.${index}.name`, message: l('Enter a header name of letters, digits and "-".') });
    else if (seenHeaders.has(lower)) errors.push({ field: `headers.${index}.name`, message: l('This header is already in the list.') });
    seenHeaders.add(lower);
    if (header.secret) {
      secretHeaders++;
      // an empty secret would go out as an empty credential header
      if ((header.value === undefined || header.value.trim() === '') && (draft.isNew || !context.secretHeaderStored(header.name))) {
        errors.push({ field: `headers.${index}.value`, message: l('Enter a value for this secret header.') });
      }
    }
  });
  if (secretHeaders > USER_MODEL_BOUNDS.secretHeaders) errors.push({ field: 'headers', message: l('A provider can have at most 16 secret headers.') });

  // a router's models come from its discovery, and a new router may hold none yet
  if (draft.models.length === 0 && draft.router === undefined) errors.push({ field: 'models', message: l('Add at least one model.') });
  if (draft.models.length > USER_MODEL_BOUNDS.modelsPerProvider) errors.push({ field: 'models', message: l('A provider can have at most {0} models.', USER_MODEL_BOUNDS.modelsPerProvider) });
  const seenModels = new Set<string>();
  draft.models.forEach((model, index) => {
    if (model.id.trim() === '') errors.push({ field: `models.${index}.id`, message: l('Enter a model id.') });
    else if (hasControlOrBidi(model.id)) errors.push({ field: `models.${index}.id`, message: l('A model id cannot contain control or text direction characters.') });
    else if (seenModels.has(model.id.trim())) errors.push({ field: `models.${index}.id`, message: l('This model id is already in the list.') });
    seenModels.add(model.id.trim());
    if (model.api !== undefined && !context.chatApis.includes(model.api)) {
      errors.push({ field: `models.${index}.api`, message: l('"api" must be one of {0}.', apiListText(context.chatApis)) });
    }
  });
  if ((secretHeaders > 0 || draft.location.kind !== 'direct') && draft.models.some((model) => model.api !== undefined && model.api !== draft.api)) {
    errors.push({ field: 'models', message: l('Models of one provider must share one API when it has a location or secret headers.') });
  }
  return errors;
}

/** Maps a validation error of the file a save would write to the form field it came from. */
export function fieldOfFileError(providerId: string, issuePath: readonly (string | number)[]): string | undefined {
  if (issuePath[0] !== 'providers' || issuePath[1] !== providerId) return undefined;
  const rest = issuePath.slice(2);
  return rest.length === 0 ? undefined : rest.join('.');
}
