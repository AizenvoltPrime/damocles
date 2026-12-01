import type { LocalizedText } from '../../../shared/localized-text';
import {
  USER_MODEL_BOUNDS,
  USER_MODEL_PROVIDER_ID,
  isEndpointPreset,
  type EndpointPreset,
  type ToolCallingReport,
  type UserModelsExportLeftOut,
  type UserModelsImportPreview,
  type UserModelsImportReference,
} from '../../../shared/user-models';
import { l } from '../../l10n';
import { configValueReferences, isCredentialHeader, unescapeConfigValue, type SidecarEntry, type UserModelsApplied } from './definitions-store';
import { escapeControlText, escapeErrorText } from './endpoint-executor';
import { sidecarEntryOf, userProviderIds } from './state';
import { baseUrlRefusal, validateModelsText, type ModelsJson, type SchemaCheck } from './validate';

export const MODELS_EXPORT_FILE_NAME = 'damocles-models.json';
export const MODELS_IMPORT_MAX_BYTES: number = 1024 * 1024;
const EXPORT_VERSION = 1;

// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bareRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** An http(s) address without its user name, password, query and fragment; undefined for any other, which is left out. */
function exportedBaseUrl(value: string): string | undefined {
  if (!URL.canParse(value.trim())) return undefined;
  const url = new URL(value.trim());
  // another scheme keeps an opaque path, where `alice:pw@host` reads as a path and not as a user name and password
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username === '' && url.password === '' && url.search === '' && url.hash === '' && !value.includes('?') && !value.includes('#')) return value;
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

function setExportedBaseUrl(record: Record<string, unknown>): void {
  if (typeof record['baseUrl'] !== 'string') return;
  const exported = exportedBaseUrl(record['baseUrl']);
  if (exported === undefined) delete record['baseUrl'];
  else record['baseUrl'] = exported;
}

export interface ModelsExport {
  text: string;
  count: number;
  leftOut: UserModelsExportLeftOut[];
}

export interface ModelsExportInputs {
  builtinIds: ReadonlySet<string>;
  /** Extension provider ids, whose entries only adjust what an extension registers. */
  extensionIds: ReadonlySet<string>;
  apiKeyStored: (providerId: string) => boolean;
}

/**
 * The export file (docs/custom-models.md "Export and import"): the snapshot's own providers an import takes, with no key, no header value
 * and no address credential, and a `damocles` section with each provider's preset, keyless flag, secret header names and
 * tool-calling reports. The names of plain headers, a provider's or a model's own, are only listed as left out.
 */
export function buildModelsExport(applied: UserModelsApplied, inputs: ModelsExportInputs): ModelsExport {
  const providers = bareRecord<Record<string, unknown>>();
  const sections = bareRecord<Record<string, unknown>>();
  const leftOut: UserModelsExportLeftOut[] = [];
  const ids = userProviderIds(applied, inputs.builtinIds).filter((id) => !inputs.extensionIds.has(id) && USER_MODEL_PROVIDER_ID.test(id));
  for (const id of ids) {
    const provider = structuredClone(applied.config.providers[id]!);
    const providerHeaders = new Set<string>();
    const modelHeaders = new Set<string>();
    const dropHeaders = (record: Record<string, unknown>, names: Set<string>): void => {
      if (isRecord(record['headers'])) for (const name of Object.keys(record['headers'])) names.add(name);
      delete record['headers'];
    };
    const apiKey = provider['apiKey'] !== undefined || inputs.apiKeyStored(id);
    delete provider['apiKey'];
    dropHeaders(provider, providerHeaders);
    setExportedBaseUrl(provider);
    if (Array.isArray(provider['models'])) {
      for (const model of provider['models']) {
        if (!isRecord(model)) continue;
        dropHeaders(model, modelHeaders);
        setExportedBaseUrl(model);
      }
    }
    if (isRecord(provider['modelOverrides'])) {
      for (const override of Object.values(provider['modelOverrides'])) if (isRecord(override)) dropHeaders(override, modelHeaders);
    }
    const entry = sidecarEntryOf(applied, id);
    for (const name of entry?.secretHeaderNames ?? []) providerHeaders.add(name);
    const headerNames = new Set([...providerHeaders, ...modelHeaders]);
    const section: Record<string, unknown> = {};
    if (entry !== undefined) section['preset'] = entry.preset;
    if (entry?.keyless === true) section['keyless'] = true;
    if (entry !== undefined && entry.secretHeaderNames.length > 0) section['secretHeaderNames'] = [...entry.secretHeaderNames];
    if (entry !== undefined && Object.keys(entry.toolCalling).length > 0) section['toolCalling'] = { ...entry.toolCalling };
    providers[id] = provider;
    if (Object.keys(section).length > 0) sections[id] = section;
    const location = entry !== undefined && entry.location.kind !== 'direct';
    if (apiKey || headerNames.size > 0 || location) {
      const name = typeof provider['name'] === 'string' && provider['name'] !== '' ? provider['name'] : id;
      leftOut.push({ providerName: escapeControlText(name), apiKey, headers: [...headerNames], location });
    }
  }
  const text = `${JSON.stringify({ providers, damocles: { version: EXPORT_VERSION, providers: sections } }, null, 2)}\n`;
  return { text, count: ids.length, leftOut };
}

/** One provider of an import as Damocles would write it. */
export interface ImportedProvider {
  id: string;
  name: string;
  baseUrl: string;
  modelCount: number;
  preset?: EndpointPreset;
  /** What models.json gets: the file's entry without a literal apiKey or a literal credential header value. */
  entry: Record<string, unknown>;
  sidecar: SidecarEntry;
  /** Literal values the file held, which go to the secret store. */
  secrets: { apiKey?: string; headers: Record<string, string> };
  references: UserModelsImportReference[];
  needsSetup: boolean;
}

export interface ImportedFile {
  providers: ImportedProvider[];
}

export type ModelsImportParse = { ok: true; file: ImportedFile } | { ok: false; reason: LocalizedText };

export interface ModelsImportRules {
  schema: SchemaCheck;
  chatApis: readonly string[];
  /** Built-in and extension provider ids, which an import may not take. */
  reservedIds: ReadonlySet<string>;
}

interface SectionEntry {
  preset?: EndpointPreset;
  keyless: boolean;
  secretHeaderNames: string[];
  toolCalling: Record<string, ToolCallingReport>;
}

function secretHeaderNameRefusal(id: string, name: string): LocalizedText | undefined {
  return HEADER_NAME.test(name) ? undefined : l('Provider "{0}" has a header name that is not valid.', id);
}

/** The file's `damocles` section per provider id; a section of another shape refuses the file. */
function parseSection(value: unknown, ids: ReadonlySet<string>): Map<string, SectionEntry> | LocalizedText {
  const entries = new Map<string, SectionEntry>();
  if (value === undefined) return entries;
  const invalid = l('The "damocles" section is not valid.');
  if (!isRecord(value) || value['version'] !== EXPORT_VERSION || !isRecord(value['providers'])) return invalid;
  for (const [id, raw] of Object.entries(value['providers'])) {
    if (!ids.has(id) || !isRecord(raw)) return invalid;
    const { preset, keyless, secretHeaderNames, toolCalling } = raw;
    if (preset !== undefined && !isEndpointPreset(preset)) return invalid;
    if (keyless !== undefined && typeof keyless !== 'boolean') return invalid;
    if (secretHeaderNames !== undefined && (!Array.isArray(secretHeaderNames) || !secretHeaderNames.every((name) => typeof name === 'string'))) return invalid;
    const names: string[] = [];
    for (const name of (secretHeaderNames ?? []) as string[]) {
      const refusal = secretHeaderNameRefusal(id, name);
      if (refusal) return refusal;
      if (!names.some((other) => other.toLowerCase() === name.toLowerCase())) names.push(name);
    }
    const reports = bareRecord<ToolCallingReport>();
    if (toolCalling !== undefined) {
      if (!isRecord(toolCalling)) return invalid;
      for (const [model, report] of Object.entries(toolCalling)) {
        if (report !== 'yes' && report !== 'no') return invalid;
        reports[model] = report;
      }
    }
    entries.set(id, { ...(preset !== undefined ? { preset } : {}), keyless: keyless === true, secretHeaderNames: names, toolCalling: reports });
  }
  return entries;
}

function referencesOf(field: string, name: string, value: string): UserModelsImportReference[] {
  // never cut: pi runs the whole command, so the callout shows all of it
  return configValueReferences(value).map((reference) => ({
    kind: reference.kind,
    value: escapeControlText(reference.value),
    field: escapeControlText(field),
    line: escapeControlText(`${JSON.stringify(name)}: ${JSON.stringify(value)}`),
  }));
}

/** Every `$NAME` and `!command` in the values pi resolves in a models.json provider: apiKey and the provider, model and override headers. */
function providerReferences(provider: Record<string, unknown>): UserModelsImportReference[] {
  const references: UserModelsImportReference[] = [];
  const headers = (prefix: string, record: unknown): void => {
    if (!isRecord(record) || !isRecord(record['headers'])) return;
    for (const [name, value] of Object.entries(record['headers'])) {
      if (typeof value === 'string') references.push(...referencesOf(`${prefix}headers.${name}`, name, value));
    }
  };
  if (typeof provider['apiKey'] === 'string') references.push(...referencesOf('apiKey', 'apiKey', provider['apiKey']));
  headers('', provider);
  if (Array.isArray(provider['models'])) provider['models'].forEach((model, index) => headers(`models.${index}.`, model));
  if (isRecord(provider['modelOverrides'])) {
    for (const [modelId, override] of Object.entries(provider['modelOverrides'])) headers(`modelOverrides.${modelId}.`, override);
  }
  return references;
}

/** The first literal credential in a model's or a model override's headers: a credential header's, or one the file names secret. */
function literalModelCredential(provider: Record<string, unknown>, sectionNamed: (name: string) => string | undefined): { model: string; header: string } | undefined {
  const scopes: [string, unknown][] = [
    ...(Array.isArray(provider['models']) ? provider['models'].map((model): [string, unknown] => [isRecord(model) ? String(model['id']) : '', model]) : []),
    ...(isRecord(provider['modelOverrides']) ? Object.entries(provider['modelOverrides']) : []),
  ];
  for (const [model, scope] of scopes) {
    if (!isRecord(scope) || !isRecord(scope['headers'])) continue;
    for (const [header, value] of Object.entries(scope['headers'])) {
      if (typeof value === 'string' && (isCredentialHeader(header) || sectionNamed(header) !== undefined) && configValueReferences(value).length === 0) return { model, header };
    }
  }
  return undefined;
}

function importedProvider(id: string, raw: Record<string, unknown>, section: SectionEntry | undefined): ImportedProvider | LocalizedText {
  const baseUrl = raw['baseUrl'];
  if (typeof baseUrl !== 'string') return l('Provider "{0}" has no "baseUrl".', id);
  const models = Array.isArray(raw['models']) ? raw['models'] : [];
  if (models.length > USER_MODEL_BOUNDS.modelsPerProvider) return l('Provider "{0}" has more than {1} models.', id, USER_MODEL_BOUNDS.modelsPerProvider);
  const refusal = baseUrlRefusal(baseUrl);
  if (refusal) return l('Provider "{0}": {1}', id, refusal);
  const origin = new URL(baseUrl.trim()).origin;
  for (const model of models) {
    if (!isRecord(model) || typeof model['baseUrl'] !== 'string') continue;
    const modelId = escapeErrorText(String(model['id']));
    const modelRefusal = baseUrlRefusal(model['baseUrl']);
    if (modelRefusal) return l('Provider "{0}": {1}', id, modelRefusal);
    // the preview shows one address per provider, and a key stored for it must reach no other
    if (new URL(model['baseUrl'].trim()).origin !== origin) return l('Provider "{0}" sends model "{1}" to another address than its own.', id, modelId);
  }
  const references = providerReferences(raw);
  const entry = structuredClone(raw);
  const secrets: ImportedProvider['secrets'] = { headers: {} };
  const keyless = section?.keyless === true;
  const apiKey = entry['apiKey'];
  if (typeof apiKey === 'string' && configValueReferences(apiKey).length === 0) {
    if (keyless) return l('Provider "{0}" has an API key but is marked as needing none.', id);
    // a literal key goes to the secret store, never models.json
    secrets.apiKey = unescapeConfigValue(apiKey);
    delete entry['apiKey'];
  } else if (typeof apiKey === 'string' && keyless) {
    return l('Provider "{0}" has an API key but is marked as needing none.', id);
  }
  const sectionNamed = (name: string): string | undefined => section?.secretHeaderNames.find((other) => other.toLowerCase() === name.toLowerCase());
  const modelCredential = literalModelCredential(raw, sectionNamed);
  if (modelCredential) {
    return l('Provider "{0}" has a credential written into the "{1}" header of model "{2}". Move it to the provider\'s headers or use $NAME.', id, escapeErrorText(modelCredential.header), escapeErrorText(modelCredential.model));
  }
  let secretHeaderNames = [...(section?.secretHeaderNames ?? [])];
  if (isRecord(entry['headers'])) {
    const kept: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(entry['headers'])) {
      const named = sectionNamed(name);
      if (typeof value === 'string' && (named !== undefined || isCredentialHeader(name)) && configValueReferences(value).length === 0) {
        const refusal = secretHeaderNameRefusal(id, name);
        if (refusal) return refusal;
        secrets.headers[named ?? name] = unescapeConfigValue(value);
        if (named === undefined && !secretHeaderNames.some((other) => other.toLowerCase() === name.toLowerCase())) secretHeaderNames.push(name);
      } else {
        // a reference pi resolves on this computer stays as written, so the same header is not also a stored secret
        if (named !== undefined) secretHeaderNames = secretHeaderNames.filter((other) => other !== named);
        kept[name] = value;
      }
    }
    if (Object.keys(kept).length > 0) entry['headers'] = kept;
    else delete entry['headers'];
  }
  if (secretHeaderNames.length > USER_MODEL_BOUNDS.secretHeaders) return l('A provider can have at most 16 secret headers.');
  const modelIds = new Set(models.flatMap((model) => (isRecord(model) && typeof model['id'] === 'string' ? [model['id']] : [])));
  const toolCalling = bareRecord<ToolCallingReport>();
  for (const [model, report] of Object.entries(section?.toolCalling ?? {})) if (modelIds.has(model)) toolCalling[model] = report;
  const preset = section?.preset;
  const name = typeof raw['name'] === 'string' && raw['name'] !== '' ? raw['name'] : id;
  return {
    id,
    name,
    baseUrl,
    modelCount: models.length,
    ...(preset !== undefined ? { preset } : {}),
    entry,
    sidecar: { location: { kind: 'direct' }, baseUrlAtWrite: baseUrl, preset: preset ?? 'other', secretHeaderNames, keyless, toolCalling },
    secrets,
    references,
    needsSetup: (!keyless && entry['apiKey'] === undefined && secrets.apiKey === undefined) || secretHeaderNames.some((header) => !Object.hasOwn(secrets.headers, header)),
  };
}

/**
 * Reads a file to import: a models.json pi would load, with Damocles' rules, an export's `damocles` section, and every provider
 * id one Damocles may write and no built-in or extension holds. Any refusal refuses the whole file; nothing is written here.
 */
export function parseModelsImport(text: string, rules: ModelsImportRules): ModelsImportParse {
  if (Buffer.byteLength(text, 'utf8') > MODELS_IMPORT_MAX_BYTES) return { ok: false, reason: l('The file is larger than 1 MiB.') };
  const noSidecar = { providers: {} };
  const read = validateModelsText(text, { schema: rules.schema, chatApis: rules.chatApis, sidecar: noSidecar });
  if (!read.ok) return { ok: false, reason: read.fileError.detail };
  const config: ModelsJson = read.config;
  const ids = Object.keys(config.providers);
  if (ids.length === 0) return { ok: false, reason: l('The file defines no providers.') };
  if (ids.length > USER_MODEL_BOUNDS.providers) return { ok: false, reason: l('The file defines more than {0} providers.', USER_MODEL_BOUNDS.providers) };
  for (const id of ids) {
    if (rules.reservedIds.has(id)) return { ok: false, reason: l('"{0}" is the id of a built-in or extension provider.', escapeErrorText(id)) };
    if (!USER_MODEL_PROVIDER_ID.test(id)) return { ok: false, reason: l('"{0}" is not a provider id Damocles can add. Use lowercase letters, digits, ".", "_" and "-".', escapeErrorText(id)) };
  }
  const sections = parseSection(config['damocles'], new Set(ids));
  if (!(sections instanceof Map)) return { ok: false, reason: sections };
  const providers: ImportedProvider[] = [];
  for (const id of ids) {
    const provider = importedProvider(id, config.providers[id]!, sections.get(id));
    if (!('entry' in provider)) return { ok: false, reason: provider };
    providers.push(provider);
  }
  // the entries as written, with their secret headers, must pass the rules a save checks (single API, header cap)
  const written = `${JSON.stringify({ providers: Object.fromEntries(providers.map((p) => [p.id, p.entry])) })}\n`;
  const sidecar = { providers: Object.fromEntries(providers.map((p) => [p.id, p.sidecar])) };
  const checked = validateModelsText(written, { schema: rules.schema, chatApis: rules.chatApis, sidecar });
  if (!checked.ok) return { ok: false, reason: checked.fileError.message };
  return { ok: true, file: { providers } };
}

export interface ImportPreviewInputs {
  token: string;
  fileName: string;
  /** The display name of an existing definition with this id. */
  existingName: (id: string) => string | undefined;
}

export function importPreviewOf(file: ImportedFile, inputs: ImportPreviewInputs): UserModelsImportPreview {
  return {
    token: inputs.token,
    fileName: inputs.fileName,
    providers: file.providers.map((provider) => {
      const existing = inputs.existingName(provider.id);
      return {
        id: provider.id,
        name: escapeErrorText(provider.name),
        baseUrl: provider.baseUrl,
        modelCount: provider.modelCount,
        ...(provider.preset !== undefined ? { preset: provider.preset } : {}),
        ...(existing !== undefined ? { replaces: { name: escapeErrorText(existing) } } : {}),
        references: provider.references,
        needsSetup: provider.needsSetup,
        defaultChecked: !provider.references.some((reference) => reference.kind === 'command'),
      };
    }),
  };
}
